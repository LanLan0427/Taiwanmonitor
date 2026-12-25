/**
 * Plays one freeway camera inside a popup. The feed is an endless MJPEG stream, so it stops
 * by itself and must be cut off explicitly: removing the <img> alone can leave it downloading.
 * The freeway bureau asks clients to wait over 40 seconds between repeated fetches.
 */
const PLAY_MS = 45_000;
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

/** Returns a function that stops playback. */
export function mountCctvPlayer(root: HTMLElement, url: string): () => void {
  const img = document.createElement('img');
  img.alt = '國道即時影像';
  img.referrerPolicy = 'no-referrer';
  img.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block;';
  const status = document.createElement('button');
  status.type = 'button';
  status.style.cssText = 'position:absolute;inset:0;width:100%;background:rgba(0,0,0,0.55);color:#fff;border:0;font-size:13px;';
  root.replaceChildren(img, status);

  let timer: number | undefined;
  let playing = false;

  const show = (text: string, canPlay: boolean) => {
    status.textContent = text;
    status.disabled = !canPlay;
    status.style.cursor = canPlay ? 'pointer' : 'default';
    status.style.display = text ? '' : 'none';
  };
  const stop = () => {
    playing = false;
    window.clearTimeout(timer);
    img.src = BLANK;
  };
  const play = () => {
    playing = true;
    show('影像載入中...', false);
    img.src = url;
    timer = window.setTimeout(() => {
      stop();
      show('▶ 已暫停以節省流量，點此繼續', true);
    }, PLAY_MS);
  };

  img.addEventListener('load', () => { if (playing) show('', false); });
  img.addEventListener('error', () => {
    if (!playing) return;
    stop();
    show('此攝影機暫時沒有影像', false);
  });
  status.addEventListener('click', play);
  play();
  return stop;
}
