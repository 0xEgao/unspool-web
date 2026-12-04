import './style.css';

const app = document.querySelector<HTMLElement>('#app')!;
app.innerHTML = `
      <h1>Bring your originals home.</h1>
      <p>Send the files you select straight to your Mac. Unspool checks the saved copy byte for byte.</p>
      <div class="grid">
        <section class="panel"><h2>On your iPhone</h2><p>Choose files and send them to a paired Mac.</p><a class="button" href="/?view=send">Send from iPhone</a></section>
        <section class="panel"><h2>On your Mac</h2><p>Choose where the archive goes and pair your iPhone.</p><a class="button secondary" href="/?view=receive">Receive on this Mac</a></section>
      </div>`;
