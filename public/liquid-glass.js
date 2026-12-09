/* Subtle pointer-tracked specular light reflection and spring segmented lens for Liquid Glass */
const reducedMotion = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : { matches: true };

const coarsePointer = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(pointer: coarse)')
  : { matches: true };

function attachSpecularSurface(surface) {
  let frame = 0;
  let lastX = 0;
  let lastY = 0;

  const paint = () => {
    frame = 0;
    const rect = surface.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    surface.style.setProperty('--lg-x', `${lastX - rect.left}px`);
    surface.style.setProperty('--lg-y', `${lastY - rect.top}px`);
  };

  surface.addEventListener('pointerenter', () => {
    if (reducedMotion.matches || coarsePointer.matches) return;
    surface.style.setProperty('--lg-glint', '1');
  });

  surface.addEventListener('pointermove', event => {
    if (reducedMotion.matches || coarsePointer.matches) return;
    lastX = event.clientX;
    lastY = event.clientY;
    if (!frame) frame = requestAnimationFrame(paint);
  });

  surface.addEventListener('pointerleave', () => {
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    surface.style.setProperty('--lg-glint', '0');
  });
}

function attachSegmentedLens(container) {
  const lens = container.querySelector('.rm-liquid-selector');
  if (!lens) return;
  const state = { x: 4, y: 4, w: 60, h: 32, tx: 4, ty: 4, tw: 60, th: 32, vx: 0, vy: 0, vw: 0, vh: 0, ready: false };
  let frame = 0;
  let measureFrame = 0;
  let lastTime = 0;

  const paint = () => {
    const stretch = reducedMotion.matches ? 0 : Math.min(Math.abs(state.vx) / 5800, 0.028);
    lens.style.transform = `translate3d(${state.x}px, ${state.y}px, 0) scale(${(state.w / state.tw) * (1 + stretch)}, ${(state.h / state.th) / (1 + stretch * 0.45)})`;
  };

  const animate = time => {
    const dt = lastTime ? Math.min((time - lastTime) / 1000, 0.025) : 1 / 60;
    lastTime = time;
    let moving = false;
    for (const [key, vel, target] of [['x', 'vx', 'tx'], ['y', 'vy', 'ty'], ['w', 'vw', 'tw'], ['h', 'vh', 'th']]) {
      state[vel] += (520 * (state[target] - state[key]) - 42 * state[vel]) * dt;
      state[key] += state[vel] * dt;
      if (Math.abs(state[target] - state[key]) < 0.02 && Math.abs(state[vel]) < 0.05) {
        state[key] = state[target];
        state[vel] = 0;
      } else {
        moving = true;
      }
    }
    paint();
    frame = moving ? requestAnimationFrame(animate) : 0;
  };

  const measure = () => {
    measureFrame = 0;
    const active = container.querySelector('[aria-pressed="true"]');
    if (!active) {
      lens.style.opacity = '0';
      return;
    }
    const a = active.getBoundingClientRect();
    const b = container.getBoundingClientRect();
    if (a.width < 1 || b.width < 1) return;
    lens.style.opacity = '1';
    state.tx = a.left - b.left - container.clientLeft;
    state.ty = a.top - b.top - container.clientTop;
    state.tw = a.width;
    state.th = a.height;
    lens.style.width = `${a.width}px`;
    lens.style.height = `${a.height}px`;
    if (!state.ready || reducedMotion.matches) {
      Object.assign(state, { x: state.tx, y: state.ty, w: a.width, h: a.height, vx: 0, vy: 0, vw: 0, vh: 0, ready: true });
      paint();
    } else if (!frame) {
      lastTime = 0;
      frame = requestAnimationFrame(animate);
    }
  };

  const schedule = () => {
    if (!measureFrame) measureFrame = requestAnimationFrame(measure);
  };

  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(schedule).observe(container);
  if (typeof MutationObserver !== 'undefined') {
    new MutationObserver(schedule).observe(container, { subtree: true, attributes: true, attributeFilter: ['aria-pressed'] });
  }
  container.addEventListener('click', schedule);
  window.addEventListener('resize', schedule, { passive: true });
  if (typeof reducedMotion.addEventListener === 'function') reducedMotion.addEventListener('change', schedule);
  schedule();
}

if (typeof document !== 'undefined') {
  for (const surface of document.querySelectorAll('[data-glass-specular]')) {
    attachSpecularSurface(surface);
  }
  for (const group of document.querySelectorAll('[data-liquid-segmented]')) {
    attachSegmentedLens(group);
  }
}
