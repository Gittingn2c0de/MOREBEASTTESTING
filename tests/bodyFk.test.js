import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createSkeletonSolver, DOF_GROUPS } from '../core/body/fk.js';

const SKELETON_PATH = path.resolve('assets/body/skeleton_core.json');
const MUSCLES_PATH = path.resolve('assets/body/muscles.json');

function loadSkeleton() {
  return JSON.parse(fs.readFileSync(SKELETON_PATH, 'utf8'));
}

test('skeleton_core counts: 80 bodies, 85 joints, 43 independent DOFs, 42 equalities', () => {
  const data = loadSkeleton();
  const solver = createSkeletonSolver(data);

  assert.equal(solver.bodyCount, 80);
  assert.equal(solver.jointCount, 85);
  assert.equal(solver.independentCount, 43);
  assert.equal(solver.equalityCount, 42);

  // Every independent DOF maps to one of the 6 UI groups
  const validGroups = new Set(DOF_GROUPS.map((g) => g.id));
  for (const j of solver.independentJoints) {
    assert.ok(validGroups.has(j.group), `Unexpected group for ${j.name}: ${j.group}`);
  }

  // Optional 700-tendon verification if complete muscles.json is present
  if (fs.existsSync(MUSCLES_PATH)) {
    const raw = fs.readFileSync(MUSCLES_PATH, 'utf8');
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null; // Partial/incomplete muscles.json handled gracefully
    }
    if (parsed && parsed.tendons && parsed.muscles) {
      assert.equal(Object.keys(parsed.tendons).length, 700);
      assert.equal(parsed.muscles.length, 700);
    }
  }
});

test('zero-pose capsule/sole grounding (-0.937 m) and skull origin height', () => {
  const solver = createSkeletonSolver(loadSkeleton());
  solver.solvePose({});

  const pelvisPos = solver.getBodyPosition('pelvis');
  assert.deepEqual(pelvisPos, [0, 0, 0]);

  const toesR = solver.getBodyPosition('toes_r');
  const calcnR = solver.getBodyPosition('calcn_r');
  const skullBodyPos = solver.getBodyPosition('head_neck');
  const skullGeomOrigin = solver.transformBodyPoint('head_neck', [0.0216, 0.1179, 0.0]);
  const capExt = solver.getCapsuleExtents();

  // Sole skin capsules sit cleanly at -0.937 m (+-0.01 m) below pelvis
  assert.ok(
    Math.abs(capExt.minY - (-0.937)) <= 0.01,
    `Expected zero-pose sole capsule minY near -0.937, got ${capExt.minY.toFixed(4)}`
  );
  assert.ok(calcnR[1] < -0.92 && toesR[1] < -0.92);
  // Head/skull base is above 0.52 m (bone mesh vertices extend another ~0.15 m up to +0.792 m)
  assert.ok(skullBodyPos[1] > 0.52 && skullGeomOrigin[1] > 0.63);
});

test('knee_angle_r = 1.0 and 2.0 match MuJoCo talus_r world positions within 3 mm', () => {
  const solver = createSkeletonSolver(loadSkeleton());

  // knee_angle_r = 1.0 -> (-0.393, -0.694, 0.062) +-0.003
  const r1 = solver.solvePose({ knee_angle_r: 1.0 });
  assert.equal(r1.violations.length, 0, 'knee_angle_r = 1.0 must stay inside equality bounds');
  const t1 = solver.getBodyPosition('talus_r');
  assert.ok(Math.abs(t1[0] - (-0.393)) <= 0.003, `talus_r@1.0 x=${t1[0]}`);
  assert.ok(Math.abs(t1[1] - (-0.694)) <= 0.003, `talus_r@1.0 y=${t1[1]}`);
  assert.ok(Math.abs(t1[2] - 0.062) <= 0.003, `talus_r@1.0 z=${t1[2]}`);

  // knee_angle_r = 2.0 -> (-0.417, -0.314, 0.051) +-0.003
  const r2 = solver.solvePose({ knee_angle_r: 2.0 });
  assert.equal(r2.violations.length, 0, 'knee_angle_r = 2.0 must stay inside equality bounds');
  const t2 = solver.getBodyPosition('talus_r');
  assert.ok(Math.abs(t2[0] - (-0.417)) <= 0.003, `talus_r@2.0 x=${t2[0]}`);
  assert.ok(Math.abs(t2[1] - (-0.314)) <= 0.003, `talus_r@2.0 y=${t2[1]}`);
  assert.ok(Math.abs(t2[2] - 0.051) <= 0.003, `talus_r@2.0 z=${t2[2]}`);
});

test('left/right mirror symmetry (z -> -z) across hip, knee, and ankle angles', () => {
  const solver = createSkeletonSolver(loadSkeleton());
  const testAngles = [
    ['hip_flexion_r', 'hip_flexion_l', 0.85, 'calcn_r', 'calcn_l'],
    ['hip_adduction_r', 'hip_adduction_l', 0.35, 'talus_r', 'talus_l'],
    ['hip_rotation_r', 'hip_rotation_l', 0.45, 'toes_r', 'toes_l'],
    ['knee_angle_r', 'knee_angle_l', 1.2, 'calcn_r', 'calcn_l'],
    ['ankle_angle_r', 'ankle_angle_l', 0.3, 'toes_r', 'toes_l'],
  ];

  for (const [jR, jL, val, bodyR, bodyL] of testAngles) {
    solver.solvePose({ [jR]: val });
    const posR = [...solver.getBodyPosition(bodyR)];

    solver.solvePose({ [jL]: val });
    const posL = [...solver.getBodyPosition(bodyL)];

    assert.ok(
      Math.abs(posR[0] - posL[0]) < 1e-4,
      `${jR}/${jL} X mismatch: ${posR[0]} vs ${posL[0]}`
    );
    assert.ok(
      Math.abs(posR[1] - posL[1]) < 1e-4,
      `${jR}/${jL} Y mismatch: ${posR[1]} vs ${posL[1]}`
    );
    assert.ok(
      Math.abs(posR[2] + posL[2]) < 1e-4,
      `${jR}/${jL} Z mirror mismatch: ${posR[2]} vs ${posL[2]}`
    );
  }
});

test('equality range reporting & knee safe-clamping at 2.0 rad', () => {
  const solver = createSkeletonSolver(loadSkeleton());

  // Safe clamp mode (default) clamps knee to 2.0 rad so beta_rotation1 stays valid
  const safeRes = solver.solvePose({ knee_angle_r: 2.3 });
  assert.equal(safeRes.violations.length, 0);
  const clampedKnee = solver.qAll[solver.jointByName.get('knee_angle_r').index];
  assert.equal(clampedKnee, 2.0);

  // Raw MJCF range (2.3 rad) triggers equality range violation on beta_rotation1
  const rawRes = solver.solvePose({ knee_angle_r: 2.3 }, { clamp: 'raw' });
  const betaViolation = rawRes.violations.find((v) => v.joint1 === 'knee_angle_r_beta_rotation1');
  assert.ok(betaViolation, 'Expected equality violation on knee_angle_r_beta_rotation1 at 2.3 rad');
  assert.ok(betaViolation.excess > 0.2, `Expected excess > 0.2 rad, got ${betaViolation.excess}`);
});
