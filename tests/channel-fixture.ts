import type { Page } from '@playwright/test';

type Delivery = { id: string; type: 'data' | 'close'; data?: string; binary?: boolean };

export async function installChannelFixture(phone: Page, mac: Page) {
  if (process.env.UNSPOOL_NATIVE_ICE === '1') return;
  for (const [page, peer] of [[phone, mac], [mac, phone]]) {
    let queue = Promise.resolve();
    await page.exposeFunction('testDeliver', (packet: Delivery) => {
      queue = queue.then(() => peer.evaluate(value => {
        (window as unknown as FixtureWindow).testReceive(value);
      }, packet)).catch(() => {});
      return queue;
    });
    await page.addInitScript(() => {
      const fixture = window as unknown as FixtureWindow;
      const channels = new Map<string, Channel>();
      class Channel extends EventTarget {
        label = 'unspool-v1';
        binaryType = 'arraybuffer';
        ordered = true;
        maxRetransmits = null;
        maxPacketLifeTime = null;
        readyState = 'connecting';
        onopen?: () => void;
        onclose?: () => void;

        constructor(readonly id: string) {
          super();
          channels.set(id, this);
        }

        open() {
          this.readyState = 'open';
          this.onopen?.();
        }

        send(data: string | Uint8Array) {
          if (this.readyState !== 'open') throw new Error('The test channel is closed');
          void fixture.testDeliver({
            id: this.id, type: 'data',
            data: typeof data === 'string' ? data : btoa(String.fromCharCode(...data)),
            binary: typeof data !== 'string',
          });
        }

        close(tellPeer = true) {
          if (this.readyState === 'closed') return;
          this.readyState = 'closed';
          channels.delete(this.id);
          this.dispatchEvent(new Event('close'));
          this.onclose?.();
          if (tellPeer) void fixture.testDeliver({ id: this.id, type: 'close' });
        }
      }

      class Peer extends EventTarget {
        signalingState = 'stable';
        connectionState = 'new';
        iceGatheringState = 'complete';
        channel?: Channel;
        localDescription?: RTCSessionDescriptionInit;
        ondatachannel?: (event: { channel: Channel }) => void;
        private id: string = crypto.randomUUID();

        createDataChannel() { return this.channel = new Channel(this.id); }
        async createOffer() { return { type: 'offer', sdp: 'v=0\ns=' + this.id + '\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel' }; }
        async createAnswer() { return { type: 'answer', sdp: 'v=0\ns=' + this.id + '\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel' }; }
        async setLocalDescription(description: RTCSessionDescriptionInit) {
          this.localDescription = description;
          this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
          if (description.type === 'answer') {
            this.channel = new Channel(this.id);
            this.channel.open();
            this.ondatachannel?.({ channel: this.channel });
          }
        }
        async setRemoteDescription(description: RTCSessionDescriptionInit) {
          if (description.type === 'offer') {
            this.signalingState = 'have-remote-offer';
            this.id = description.sdp!.split('\ns=')[1].split('\n')[0];
          } else {
            this.signalingState = 'stable';
            this.channel?.open();
          }
        }
        close() {
          this.connectionState = 'closed';
          this.channel?.close();
        }
      }

      fixture.testReceive = packet => {
        const channel = channels.get(packet.id);
        if (!channel) return;
        if (packet.type === 'close') { channel.close(false); return; }
        const data = packet.binary ? Uint8Array.from(atob(packet.data!), value => value.charCodeAt(0)).buffer : packet.data;
        channel.dispatchEvent(new MessageEvent('message', { data }));
      };
      Object.defineProperty(window, 'RTCPeerConnection', { value: Peer });
      Object.defineProperty(window, 'RTCDataChannel', { value: Channel });
      if (fixture.testInstallInterrupt) fixture.testInstallInterrupt();
    });
  }
}

interface FixtureWindow extends Window {
  testDeliver: (delivery: Delivery) => Promise<void>;
  testReceive: (delivery: Delivery) => void;
  testInstallInterrupt?: () => void;
}
