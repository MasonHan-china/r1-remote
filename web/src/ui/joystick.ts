import { joystickToMotor } from '../protocol/blufi';

export interface JoystickCallbacks {
  getMaxSpeed: () => number;
  onDrive: (left: number, right: number) => void;
  onRelease: () => void;
}

export interface JoystickHandle {
  unmount: () => void;
  reset: () => void;
}

export function mountVirtualJoystick(container: HTMLElement, cb: JoystickCallbacks): JoystickHandle {
  container.innerHTML = `
    <div class="joy-base" role="application" aria-label="虚拟摇杆">
      <div class="joy-deadzone"></div>
      <div class="joy-cross-h"></div>
      <div class="joy-cross-v"></div>
      <div class="joy-label joy-n">前</div>
      <div class="joy-label joy-s">后</div>
      <div class="joy-label joy-w">左</div>
      <div class="joy-label joy-e">右</div>
      <div class="joy-knob"></div>
    </div>
  `;

  const base = container.querySelector<HTMLElement>('.joy-base')!;
  const knob = container.querySelector<HTMLElement>('.joy-knob')!;

  let activePointerId: number | null = null;
  let lastLeft = 0;
  let lastRight = 0;

  const updateKnob = (clientX: number, clientY: number) => {
    const rect = base.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const maxR = rect.width * 0.36;

    const dx = clientX - cx;
    const dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    const clampedDist = Math.min(maxR, dist);
    const angle = Math.atan2(dy, dx);
    const px = dist > 0 ? Math.cos(angle) * clampedDist : 0;
    const py = dist > 0 ? Math.sin(angle) * clampedDist : 0;

    knob.style.transform = `translate(${px.toFixed(1)}px, ${py.toFixed(1)}px)`;

    const nx = maxR > 0 ? px / maxR : 0;
    const ny = maxR > 0 ? -py / maxR : 0; // screen up = forward (+1)
    const { left, right } = joystickToMotor(nx, ny, cb.getMaxSpeed(), 0.15);

    // Avoid spamming (0, 0) at 60Hz while finger stays inside deadzone
    if (left === 0 && right === 0 && lastLeft === 0 && lastRight === 0) {
      return;
    }
    lastLeft = left;
    lastRight = right;
    cb.onDrive(left, right);
  };

  const resetVisualAndCapture = (notifyRelease: boolean) => {
    const prevId = activePointerId;
    activePointerId = null;
    lastLeft = 0;
    lastRight = 0;
    if (prevId !== null) {
      try {
        if (base.hasPointerCapture(prevId)) {
          base.releasePointerCapture(prevId);
        }
      } catch {
        // ignore
      }
    }
    knob.style.transform = 'translate(0px, 0px)';
    knob.classList.remove('active');
    if (notifyRelease) {
      cb.onRelease();
    }
  };

  const onPointerDown = (e: PointerEvent) => {
    if (activePointerId !== null) return;
    e.preventDefault();
    activePointerId = e.pointerId;
    try {
      base.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture unsupported
    }
    knob.classList.add('active');
    updateKnob(e.clientX, e.clientY);
  };

  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerId !== activePointerId) return;
    e.preventDefault();
    updateKnob(e.clientX, e.clientY);
  };

  const onPointerEnd = (e: PointerEvent) => {
    if (e.pointerId !== activePointerId) return;
    e.preventDefault();
    resetVisualAndCapture(true);
  };

  const preventContext = (e: Event) => e.preventDefault();

  base.addEventListener('pointerdown', onPointerDown);
  base.addEventListener('pointermove', onPointerMove);
  base.addEventListener('pointerup', onPointerEnd);
  base.addEventListener('pointercancel', onPointerEnd);
  base.addEventListener('lostpointercapture', onPointerEnd);
  base.addEventListener('contextmenu', preventContext);

  return {
    reset: () => resetVisualAndCapture(false),
    unmount: () => {
      resetVisualAndCapture(false);
      base.removeEventListener('pointerdown', onPointerDown);
      base.removeEventListener('pointermove', onPointerMove);
      base.removeEventListener('pointerup', onPointerEnd);
      base.removeEventListener('pointercancel', onPointerEnd);
      base.removeEventListener('lostpointercapture', onPointerEnd);
      base.removeEventListener('contextmenu', preventContext);
    },
  };
}
