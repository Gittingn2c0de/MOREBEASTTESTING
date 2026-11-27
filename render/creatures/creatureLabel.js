import * as THREE from 'three';

/**
 * Floating 2D screen-projected mood + active skill badge & speech bubble
 * positioned above the articulated creature's head.
 */
export function createCreatureLabel(containerEl) {
  const root = document.createElement('div');
  root.className = 'creature-label-overlay';
  root.hidden = true;

  const bubble = document.createElement('div');
  bubble.className = 'creature-say-bubble';
  bubble.hidden = true;

  const pill = document.createElement('div');
  pill.className = 'creature-status-badge';

  const moodDot = document.createElement('span');
  moodDot.className = 'creature-mood-dot';

  const textSpan = document.createElement('span');
  textSpan.className = 'creature-badge-text';
  textSpan.textContent = 'calm · idle';

  pill.append(moodDot, textSpan);
  root.append(bubble, pill);
  if (containerEl) {
    containerEl.appendChild(root);
  }

  const worldPos = new THREE.Vector3();

  function update({ visible, position, mood, activeSkill, sayText, attentionCue, camera, width, height }) {
    if (!visible || !position || !camera) {
      root.hidden = true;
      return;
    }

    worldPos.set(position.x, (position.y ?? 1.0) + 1.05, position.z);
    worldPos.project(camera);

    // Hide if behind camera
    if (worldPos.z < -1 || worldPos.z > 1) {
      root.hidden = true;
      return;
    }

    const sx = (worldPos.x * 0.5 + 0.5) * width;
    const sy = (-worldPos.y * 0.5 + 0.5) * height;

    if (sx < -40 || sx > width + 40 || sy < -40 || sy > height + 40) {
      root.hidden = true;
      return;
    }

    root.hidden = false;
    root.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`;

    const moodStr = mood || 'calm';
    root.dataset.mood = moodStr;
    const skillStr = attentionCue ? '...' : (activeSkill || 'idle');
    textSpan.textContent = `${moodStr} · ${skillStr}`;

    if (sayText) {
      bubble.hidden = false;
      bubble.textContent = sayText;
    } else {
      bubble.hidden = true;
    }
  }

  function dispose() {
    root.remove();
  }

  return {
    update,
    dispose,
    element: root,
  };
}
