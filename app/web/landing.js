/* Standalone welcome screen. Does not load planner scripts or change saved data. */
(() => {
  const video = document.querySelector('#welcome-video');
  const controls = document.querySelector('#video-controls');
  const play = document.querySelector('#video-play');
  const sound = document.querySelector('#video-sound');
  const status = document.querySelector('#video-status');
  let failed = false;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  video.muted = true;
  function sync() {
    play.textContent = failed ? 'Retry video' : video.paused ? 'Play video' : 'Pause video';
    play.setAttribute('aria-label', failed ? 'Retry background video' : video.paused ? 'Play background video' : 'Pause background video');
    sound.textContent = video.muted ? 'Sound off' : 'Sound on';
    sound.setAttribute('aria-label', video.muted ? 'Unmute background video' : 'Mute background video');
    sound.setAttribute('aria-pressed', String(!video.muted));
  }
  async function tryPlay() {
    try { await video.play(); }
    catch (error) {
      if (error.name === 'NotAllowedError') { controls.hidden = false; status.textContent = 'Press Play video to start.'; }
      // Media errors are handled by unavailable(); an interrupted play is harmless.
    }
    sync();
  }
  video.addEventListener('loadedmetadata', () => { controls.hidden = false; sync(); });
  video.addEventListener('loadeddata', () => { video.classList.add('has-frame'); controls.hidden = false; sync(); });
  video.addEventListener('canplay', () => { controls.hidden = false; }, {once: true});
  for (const event of ['play', 'pause', 'volumechange']) video.addEventListener(event, sync);
  const unavailable = () => {
    failed = true; controls.hidden = false;
    status.textContent = 'Video could not play. Retry, or continue with Get Started.';
    // Keep any decoded frame visible; never fade the video away after it starts.
    sync();
  };
  video.addEventListener('playing', () => {
    failed = false; status.textContent = ''; controls.hidden = false;
    video.classList.add('has-frame'); sync();
  });
  video.addEventListener('error', unavailable);
  video.querySelector('source').addEventListener('error', unavailable);
  play.addEventListener('click', () => {
    if (failed) { failed = false; status.textContent = ''; video.load(); tryPlay(); }
    else if (video.paused) tryPlay();
    else video.pause();
  });
  sound.addEventListener('click', () => { video.muted = !video.muted; sync(); });
  reducedMotion?.addEventListener?.('change', event => { if (event.matches) video.pause(); });
  // Muted playback supports browser autoplay rules; reduced-motion users opt in.
  if (!reducedMotion?.matches) tryPlay();
  sync();
  fetch('/api/version').then(r => r.ok ? r.json() : null).then(release => {
    if (release?.version) document.querySelector('#welcome-version').textContent = `v${release.version}`;
  }).catch(() => {});
})();
