import { api, type Device, isHex, type Pair, random, sign, verify } from './identity';
import { loadProtocol } from './protocol';

type Description = { v: 1; id: string; pair: string; from: string; to: string; time: number; kind: 'offer' | 'answer'; sdp: string };
type Wire = { type: 'signal' | 'lease' | 'revoked' | 'unavailable' | 'transfer' | 'receipt' | 'cancelled'; pair: string; payload?: string; signature?: string; ready?: boolean; expires?: number };
export class Link {
  private socket?: WebSocket;
  private timer?: number;
  private retry?: number;
  private stopped = false;
  private opening = 0;
  private leases = new Map<string, number>();
  private seen = new Map<string, number>();
  private current?: { pair: Pair; pc: RTCPeerConnection; id: string; dispose: (reason: string) => void };
  public ready = new Map<string, boolean>();

  constructor(
    private readonly device: Device,
    private readonly pairs: () => Pair[],
    private readonly isReady: () => Promise<boolean>,
    private readonly stun: string | null,
    private readonly receive: (channel: RTCDataChannel, pair: Pair, ok: () => boolean) => void,
    private readonly onState: (reason?: string) => void,
    private readonly reauthenticate: () => Promise<void>,
    private readonly signalOrigin?: string | null,
  ) {}

  open() {
    this.stopped = false;
    const opening = ++this.opening;
    void this.openSocket(opening).catch(error => {
      if (this.stopped || opening !== this.opening) return;
      this.fail(error instanceof Error ? error.message : 'Could not open signaling');
      this.scheduleReconnect();
    });
  }

  private async openSocket(opening: number) {
    const url = new URL('/v1/signal', this.signalOrigin ?? location.origin);
    const { ticket } = this.signalOrigin ? await api<{ ticket: string }>('/signal-ticket', {}) : { ticket: undefined };
    if (this.stopped || opening !== this.opening) return;
    if (this.signalOrigin && !isHex(ticket, 32)) throw new Error('Invalid signaling ticket');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = ticket ? new WebSocket(url, ['unspool-signal-v1', 'ticket.' + ticket]) : new WebSocket(url);
    this.socket = socket;
    socket.onopen = () => {
      if (socket !== this.socket) return;
      void this.refresh();
      this.timer = window.setInterval(() => void this.refresh(), 7000);
    };
    socket.onmessage = ({ data }) => {
      if (socket !== this.socket) return;
      void this.onMessage(JSON.parse(data)).catch(error => this.fail(error.message));
    };
    socket.onclose = () => {
      if (socket !== this.socket) return;
      clearInterval(this.timer);
      this.ready.clear();
      this.leases.clear();
      this.fail('Connection paused because signaling is offline');
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    clearTimeout(this.retry);
    this.retry = window.setTimeout(async () => {
      await this.reauthenticate().catch(() => {});
      if (!this.stopped) this.open();
    }, 2000);
  }

  close() {
    this.stopped = true;
    clearTimeout(this.retry);
    clearInterval(this.timer);
    this.socket?.close();
    this.fail('Connection paused');
  }

  private send(message: object) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('Waiting for the connection service');
    this.socket.send(JSON.stringify(message));
  }

  async refresh() {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    const ready = await this.isReady().catch(() => false);
    if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) return;
    this.send({ type: 'presence', ready });
    for (const pair of this.pairs().slice(0, 24)) this.send({ type: 'lease', pair: pair.id });
    if (this.current && (!this.allowed(this.current.pair) || !ready)) this.fail('Connection paused');
  }

  private allowed(pair: Pair) {
    return this.socket?.readyState === WebSocket.OPEN && Date.now() < (this.leases.get(pair.id) ?? 0);
  }

  private fail(reason: string) {
    const current = this.current;
    this.current = undefined;
    if (current) {
      current.pc.close();
      current.dispose(reason);
    }
    this.onState(reason);
  }

  finish(pair: Pair) {
    if (this.current?.pair.id !== pair.id) return;
    const current = this.current;
    this.current = undefined;
    current.pc.close();
  }

  private configure(pair: Pair) {
    const pc = new RTCPeerConnection({ iceServers: this.stun ? [{ urls: this.stun }] : [] });
    pc.onconnectionstatechange = () => {
      if (this.current?.pc === pc && ['failed', 'closed'].includes(pc.connectionState)) {
        this.fail('No direct connection. Try the same Wi-Fi, then retry.');
      }
    };
    return pc;
  }

  async connect(pair: Pair): Promise<RTCDataChannel> {
    if (this.current) throw new Error('A transfer is already open');
    if (!this.allowed(pair) || !this.ready.get(pair.id)) throw new Error('Waiting for Mac. Keep the receiver page open.');
    const pc = this.configure(pair);
    const channel = pc.createDataChannel('unspool-v1', { ordered: true });
    channel.binaryType = 'arraybuffer';
    const id = random();
    const opened = new Promise<RTCDataChannel>((resolve, reject) => {
      const timeout = window.setTimeout(() => this.fail('No direct connection. Try the same Wi-Fi, then retry.'), 22000);
      this.current = { pair, pc, id, dispose: reason => { clearTimeout(timeout); reject(new Error(reason)); } };
      channel.onopen = () => {
        clearTimeout(timeout);
        if (viable(pc)) resolve(channel);
        else this.fail('This connection cannot carry direct file transfers.');
      };
    });
    void (async () => {
      await pc.setLocalDescription(await pc.createOffer());
      await gather(pc);
      if (this.current?.pc === pc) await this.publish(pair, id, 'offer', pc.localDescription?.sdp);
    })().catch(error => this.fail(error.message));
    return opened;
  }

  check(pair: Pair) {
    return this.allowed(pair) && (!this.current || viable(this.current.pc));
  }

  private async publish(pair: Pair, id: string, kind: Description['kind'], sdp: string | undefined) {
    const core = await loadProtocol();
    if (!sdp || !core.directSdpAllowed(sdp)) throw new Error('A direct route is required');
    const from = this.device.id;
    const payload = JSON.stringify({
      v: 1, id, pair: pair.id, from, to: from === pair.mac ? pair.phone : pair.mac,
      time: Date.now(), kind, sdp,
    } satisfies Description);
    this.send({ type: 'signal', pair: pair.id, payload, signature: await sign(this.device, core.signalMessage(payload)) });
  }

  private async onMessage(wire: Wire) {
    const pair = this.pairs().find(item => item.id === wire.pair);
    if (!pair) return;
    if (wire.type === 'revoked') {
      this.leases.delete(pair.id);
      this.ready.delete(pair.id);
      if (this.current?.pair.id === pair.id) this.fail('This Mac was unpaired.');
      this.onState('This pairing was revoked.');
      return;
    }
    if (wire.type === 'lease') {
      this.leases.set(pair.id, Math.min((wire.expires ?? 0) * 1000, Date.now() + 26000));
      this.ready.set(pair.id, Boolean(wire.ready));
      this.onState();
      return;
    }
    if (wire.type === 'unavailable') {
      if (this.current?.pair.id === pair.id) this.fail('The other device is unavailable. Try again.');
      return;
    }
    if (wire.type !== 'signal' || typeof wire.payload !== 'string' || !this.allowed(pair)) return;
    const core = await loadProtocol();
    const peer = pair.mac === this.device.id ? pair.phone : pair.mac;
    const kind = pair.mac === this.device.id ? 'offer' : 'answer';
    if (!core.directDescriptionMatches(wire.payload, pair.id, peer, this.device.id, kind, Date.now()) ||
      !await verify(pair.peerKey, core.signalMessage(wire.payload), wire.signature) || !this.allowed(pair)) return;
    const desc: Description = JSON.parse(wire.payload);
    if (desc.kind === 'answer' && pair.phone === this.device.id && this.current?.id === desc.id &&
      this.current.pair.id === pair.id && this.current.pc.signalingState === 'have-local-offer') {
      await this.current.pc.setRemoteDescription({ type: 'answer', sdp: desc.sdp });
      return;
    }
    for (const [id, time] of this.seen) if (Date.now() > time) this.seen.delete(id);
    if (desc.kind !== 'offer' || pair.mac !== this.device.id || this.current || this.seen.has(desc.id) ||
      !await this.isReady() || this.current) return;
    this.seen.set(desc.id, desc.time + 45_000);
    const pc = this.configure(pair);
    const timeout = window.setTimeout(() => this.fail('The phone did not establish a direct connection'), 20000);
    this.current = { pair, pc, id: desc.id, dispose: () => clearTimeout(timeout) };
    pc.ondatachannel = ({ channel }) => {
      if (channel.label !== 'unspool-v1' || !channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
        channel.close();
        return;
      }
      clearTimeout(timeout);
      channel.binaryType = 'arraybuffer';
      channel.onclose = () => this.finish(pair);
      this.receive(channel, pair, () => this.allowed(pair) && viable(pc));
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: desc.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gather(pc);
    if (this.current?.pc === pc) await this.publish(pair, desc.id, 'answer', pc.localDescription?.sdp);
  }
}

function viable(pc: RTCPeerConnection) {
  const transport = pc.sctp?.transport.iceTransport;
  const route = transport?.getSelectedCandidatePair?.();
  return (pc.sctp?.maxMessageSize ?? 16384) >= 16384
    && route?.local.type !== 'relay' && route?.remote.type !== 'relay';
}

function gather(pc: RTCPeerConnection) {
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timeout);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const timeout = setTimeout(done, 4000);
    pc.addEventListener('icegatheringstatechange', check);
    check();
  });
}
