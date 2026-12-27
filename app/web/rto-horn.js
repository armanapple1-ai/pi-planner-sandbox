/* Clicking the RTO logo sounds a train horn and sends the 3D train out of the logo at the viewer.
 * Synthesised with Web Audio (no audio file): three reed-like tones form the chord of an
 * air horn, shaped with a quick swell, slight pitch sag and a soft release.
 */
(() => {
  'use strict';
  let ctx = null, playing = false;
  const CHORD = [311.1, 370.0, 466.2]; // E♭4 · F♯4 · B♭4, a classic three-chime horn chord
  const LENGTH = 1.25;                // seconds

  function horn() {
    if (playing) return;
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    ctx = ctx || new AudioContext();
    if (ctx.state === 'suspended') ctx.resume();
    playing = true;
    const now = ctx.currentTime;

    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, now);
    master.gain.exponentialRampToValueAtTime(0.22, now + 0.06);   // swell in
    master.gain.setValueAtTime(0.22, now + LENGTH - 0.3);
    master.gain.exponentialRampToValueAtTime(0.0001, now + LENGTH); // release
    // Warm the brassy edge like a horn bell.
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass'; tone.frequency.value = 1800; tone.Q.value = 0.8;
    const body = ctx.createBiquadFilter();
    body.type = 'peaking'; body.frequency.value = 650; body.gain.value = 6;
    master.connect(tone).connect(body).connect(ctx.destination);

    CHORD.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(freq * 0.97, now);                 // air pressure builds…
      osc.frequency.linearRampToValueAtTime(freq, now + 0.08);        // …up to pitch
      osc.frequency.linearRampToValueAtTime(freq * 0.985, now + LENGTH); // slight sag as it fades
      osc.detune.value = (i - 1) * 4;                                  // chorus between chimes
      const vibrato = ctx.createOscillator(), depth = ctx.createGain();
      vibrato.frequency.value = 5.5; depth.gain.value = 1.2;
      vibrato.connect(depth).connect(osc.frequency);
      const level = ctx.createGain(); level.gain.value = 0.34;
      osc.connect(level).connect(master);
      osc.start(now); vibrato.start(now);
      osc.stop(now + LENGTH + 0.05); vibrato.stop(now + LENGTH + 0.05);
    });
    setTimeout(() => { playing = false; }, LENGTH * 1000);
  }

  /* The charge: the welcome page's 3D power car pulls out of the logo and comes down the track at
   * the viewer (rto-charge.js, built from login-ui/src/rto-train/charge.js). Three.js is heavy, so
   * it loads the first time the pointer or focus reaches the logo, and warms up before the click.
   */
  let charging = false, chargeLoad = null;

  function loadCharge() {
    if (!chargeLoad) chargeLoad = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'rto-charge.js';
      script.async = true;
      script.onload = () => window.RTOCharge ? window.RTOCharge.ready.then(resolve, reject) : reject(new Error('rto-charge.js did not register'));
      script.onerror = () => reject(new Error('rto-charge.js failed to load'));
      document.head.appendChild(script);
    });
    return chargeLoad;
  }

  function charge(logo) {
    const train = logo.querySelector('.rto-body');
    if (charging || !train) return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    charging = true;
    loadCharge()
      .then(api => {
        const box = train.getBoundingClientRect();
        return api.play({
          from: {x: box.left + box.width / 2, y: box.top + box.height / 2, height: box.height},
          onLaunch: () => logo.classList.add('is-departed'),   // the logo's train has left its tile
        });
      })
      .catch(error => console.warn('RTO charge unavailable:', error))
      .then(() => { logo.classList.remove('is-departed'); charging = false; });
  }

  function sound(logo) {
    horn();
    charge(logo);
    logo.classList.remove('is-horning'); void logo.offsetWidth; logo.classList.add('is-horning');
    setTimeout(() => logo.classList.remove('is-horning'), LENGTH * 1000);
  }

  function prepare() {
    const logo = document.querySelector('.rto-logo');
    if (!logo || logo.dataset.horn) return;
    logo.dataset.horn = 'ready';
    logo.setAttribute('role', 'button');
    logo.tabIndex = 0;
    logo.setAttribute('aria-label', 'RTO, Release Train Office. Sound the horn');
    logo.title = 'Release Train Office · click to sound the horn';
    logo.addEventListener('click', () => sound(logo));
    logo.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sound(logo); } });
    const warm = () => { loadCharge().catch(() => {}); };
    logo.addEventListener('pointerenter', warm, {once: true});
    logo.addEventListener('focus', warm, {once: true});
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', prepare); else prepare();
})();
