import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';

import { generateTerrain } from '../core/terrain.js';
import { generatePlacement } from '../core/placement.js';
import { createCreatureController } from '../core/body/gait.js';
import { createSkillExecutor } from '../core/body/skills/executor.js';
import { validatePoseSkill } from '../core/body/skills/poseValidator.js';
import { validateCortexResponse } from '../core/cortex/schema.js';
import { createCortex } from '../core/cortex/cortex.js';
import { createGeminiProvider } from '../core/cortex/geminiProvider.js';

const skeletonData = JSON.parse(
  await fs.readFile(new URL('../assets/body/skeleton_core.json', import.meta.url), 'utf8')
);

function createWorldEnv(seed = '41827') {
  const terrain = generateTerrain({ seed, segments: 256, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const mc = terrain.features?.meadowCenter ?? { x: 0, z: 0 };
  const spawn = placement.navigation.findNearestWalkable(mc.x, mc.z, 30) ?? { x: 0, z: 0 };
  const summits = placement.navigation.findSummits(spawn, { allowScramble: true });
  const worldAdapter = {
    waterLevel: terrain.waterLevel,
    worldSize: terrain.worldSize,
    sampleHeight: terrain.sampleHeight,
    slopeDegreesAt: terrain.slopeDegreesAt,
    navigation: placement.navigation,
    obstacles: placement.objects,
    allowScramble: true,
  };
  const controller = createCreatureController(skeletonData, worldAdapter, {
    seed,
    x: spawn.x,
    z: spawn.z,
    heading: 0,
    allowScramble: true,
  });
  const executor = createSkillExecutor({
    controller,
    terrain,
    placement,
    summits,
    seed,
  });
  return { terrain, placement, spawn, summits, controller, executor };
}

function stepSim(controller, executor, seconds, dt = 1 / 60) {
  let maxViol = 0;
  const steps = Math.ceil(seconds / dt);
  for (let i = 0; i < steps; i++) {
    executor.step(dt);
    controller.step(dt);
    const t = controller.getTelemetry();
    if (t.jointViolations > maxViol) maxViol = t.jointViolations;
  }
  return maxViol;
}

test('C1.1 Pose validator rejects out_of_range, too_fast, unbalanced and clamps minor overshoots', () => {
  const { controller } = createWorldEnv('41827');

  const minor = validatePoseSkill(
    {
      keyframes: [
        { t: 0, joints: { shoulder_elv_r: 0.2 } },
        { t: 0.8, joints: { shoulder_elv_r: 3.22 } }, // 3.1 max + 0.12 overshoot -> clamp
      ],
    },
    controller.solver
  );
  assert.equal(minor.ok, true);
  assert.equal(minor.clampCount, 1);

  const outOfRange = validatePoseSkill(
    {
      keyframes: [
        { t: 0, joints: { shoulder_elv_r: 0.2 } },
        { t: 1.0, joints: { shoulder_elv_r: 5.5 } },
      ],
    },
    controller.solver
  );
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.reason, 'out_of_range');

  const tooFast = validatePoseSkill(
    {
      keyframes: [
        { t: 0, joints: { elbow_flexion_r: 0.0 } },
        { t: 0.2, joints: { elbow_flexion_r: 2.0 } }, // 10 rad/s > 4 rad/s
      ],
    },
    controller.solver
  );
  assert.equal(tooFast.ok, false);
  assert.equal(tooFast.reason, 'too_fast');

  const unbalanced = validatePoseSkill(
    {
      keyframes: [
        { t: 0, joints: { hip_flexion_r: 0.03, hip_flexion_l: 0.03 } },
        { t: 1.0, joints: { hip_flexion_r: 1.85, hip_flexion_l: 1.85, knee_angle_r: 0.0, knee_angle_l: 0.0 } },
      ],
    },
    controller.solver
  );
  assert.equal(unbalanced.ok, false);
  assert.equal(unbalanced.reason, 'unbalanced');
});

test('C1.2 All 15 baseline skills execute with preconditions, duration, outcome, and 0 joint violations', () => {
  const { controller, executor, placement, summits } = createWorldEnv('41827');
  let peakViol = 0;

  // Reject unsafe/water walk target
  const waterFail = executor.startSkill('walk_to', { x: 124, z: 124 });
  assert.equal(waterFail.ok, false);

  const nearPt = placement.navigation.randomReachablePoint(() => 0.42, {
    from: controller.getTelemetry().position,
    minDist: 4,
    maxDist: 9,
  });

  const sequence = [
    ['look_at', { bearing_deg: 65, seconds: 1.0 }],
    ['turn_to', { bearing_deg: -35 }],
    ['wave', { side: 'right' }],
    ['point_at', { target: 'landmark-0', side: 'left' }],
    ['stretch', {}],
    ['crouch', { seconds: 1.2 }],
    ['stand', {}],
    ['sit_on_ground', { seconds: 2.0 }],
    ['stand', {}],
    ['pose', {
      keyframes: [
        { t: 0, joints: { shoulder_elv_r: 0.2, shoulder_elv_l: 0.2 } },
        { t: 0.6, joints: { shoulder_elv_r: 1.8, shoulder_elv_l: 1.8, T12_L1_FE: 0.12 } },
        { t: 1.2, joints: { shoulder_elv_r: 0.2, shoulder_elv_l: 0.2, T12_L1_FE: 0.0 } },
      ],
    }],
    ['walk_to', { x: nearPt.x, z: nearPt.z, speed: 1.15 }],
    ['wander', { max_dist_m: 12, speed: 1.0 }],
    ['stop', {}],
    ['wait', { seconds: 1.1 }],
  ];

  if (summits.length > 0) {
    sequence.push(['ascend', { landmark: summits[0].id }]);
  }

  for (const [name, args] of sequence) {
    const startRes = executor.startSkill(name, args);
    assert.equal(startRes.ok, true, `Skill ${name} failed precondition: ${JSON.stringify(startRes)}`);
    const maxSec = name === 'walk_to' || name === 'wander' ? 18 : name === 'ascend' ? 6 : 6;
    const stepLim = Math.ceil(maxSec * 60);
    for (let s = 0; s < stepLim; s++) {
      executor.step(1 / 60);
      controller.step(1 / 60);
      const t = controller.getTelemetry();
      if (t.jointViolations > peakViol) peakViol = t.jointViolations;
      if (executor.isIdle() || (name === 'ascend' && s > 180)) {
        if (name === 'ascend' && !executor.isIdle()) {
          executor.interruptActive('plan');
        }
        break;
      }
    }
    const outcomes = executor.getLastOutcomes();
    const last = outcomes[outcomes.length - 1];
    assert.ok(last, `Missing outcome for ${name}`);
    assert.equal(last.skill, name);
    assert.ok(['done', 'interrupted'].includes(last.status), `${name} status was ${last.status} (${last.reason})`);
  }

  // Test jump skill explicitly from spawn
  controller.reset({ x: controller.getTelemetry().position.x, z: controller.getTelemetry().position.z });
  const envFlat = createWorldEnv('41827');
  const jmp = envFlat.executor.startSkill('jump', { dir_deg: 0, distance_m: 0.85 });
  assert.equal(jmp.ok, true, `Jump precondition failed: ${JSON.stringify(jmp)}`);
  peakViol = Math.max(peakViol, stepSim(envFlat.controller, envFlat.executor, 1.3));
  const jOut = envFlat.executor.getLastOutcomes().at(-1);
  assert.equal(jOut.skill, 'jump');
  assert.equal(jOut.status, 'done');
  assert.ok(jOut.measured.landingErrorM < 0.05, `Jump landing error too high: ${jOut.measured.landingErrorM}`);
  assert.equal(peakViol, 0, 'Zero joint limit violations allowed across all skills');
});

test('C1.3 50 jump attempts across 3 seeds report landing error stats and zero joint violations', () => {
  const seeds = ['41827', '10293', '77412'];
  let attempted = 0;
  let completed = 0;
  let rejected = 0;
  let maxLandingErr = 0;
  let sumLandingErr = 0;
  let maxViol = 0;

  for (const seed of seeds) {
    const { terrain, placement, controller, executor } = createWorldEnv(seed);
    const baseSpawn = controller.getTelemetry().position;

    for (let i = 0; i < 17 && attempted < 50; i++) {
      attempted++;
      const spot = placement.navigation.randomReachablePoint(
        () => ((attempted * 31 + i * 17) % 97) / 97,
        { from: baseSpawn, minDist: 2, maxDist: 28, allowScramble: false }
      ) ?? baseSpawn;
      const dirDeg = (attempted * 47) % 360;
      const dist = 0.5 + ((attempted % 5) * 0.2);

      executor.reset();
      controller.reset({ x: spot.x, z: spot.z, heading: (dirDeg * Math.PI) / 180 });
      const res = executor.startSkill('jump', { dir_deg: dirDeg, distance_m: dist });
      if (!res.ok) {
        rejected++;
        assert.ok(
          ['landing_unwalkable', 'landing_in_water', 'landing_too_high', 'landing_too_low', 'landing_blocked_by_obstacle', 'landing_out_of_bounds'].includes(res.outcome.reason),
          `Unexpected jump reject reason: ${res.outcome.reason}`
        );
        continue;
      }
      maxViol = Math.max(maxViol, stepSim(controller, executor, 1.25));
      const last = executor.getLastOutcomes().at(-1);
      assert.equal(last.status, 'done');
      completed++;
      sumLandingErr += last.measured.landingErrorM;
      if (last.measured.landingErrorM > maxLandingErr) {
        maxLandingErr = last.measured.landingErrorM;
      }
      assert.ok(Math.abs(last.measured.heightDeltaM) <= 0.6);
      assert.ok(terrain.sampleHeight(controller.getTelemetry().position.x, controller.getTelemetry().position.z) >= terrain.waterLevel + 0.4);
    }
  }

  assert.equal(attempted, 50);
  assert.ok(completed >= 25, `Expected at least 25 valid jumps out of 50, got ${completed}`);
  assert.ok(maxLandingErr < 0.05, `Max jump landing error ${maxLandingErr} >= 0.05m`);
  assert.equal(maxViol, 0);
  const meanLandingErr = completed > 0 ? sumLandingErr / completed : 0;
  console.log(`C1.3 jump stats (50 attempts / 3 seeds): completed=${completed}, rejected=${rejected}, meanErr=${meanLandingErr.toFixed(4)}m, maxErr=${maxLandingErr.toFixed(4)}m, violations=${maxViol}`);
});

test('C1.4 Schema validator handles malformed/oversized/unknown-skill responses without throwing', () => {
  const { executor } = createWorldEnv('41827');

  const badJson = validateCortexResponse('{{{not json', { executor });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.fatalReason, 'invalid_json');

  const weird = validateCortexResponse({
    thought: 'X'.repeat(400),
    mood: 'furious_banana',
    utterance_response: { utterance_id: 'u1', decision: 'explode', reason: 'Y'.repeat(300) },
    plan: [
      { skill: 'fly_to_moon', args: {} },
      { skill: 'walk_to', args: { x: 124, z: 124, speed: 99 } }, // in sea + speed clamped
      { skill: 'wait', args: { seconds: 999 } },
      { skill: 'wave', args: { side: 'LEFT' } },
      { skill: 'stretch', args: {} },
      { skill: 'stop', args: {} },
    ],
    say: 'Z'.repeat(180),
    memory: 'M'.repeat(300),
  }, { executor, lastUtteranceId: 'u1' });

  assert.equal(weird.ok, true);
  assert.equal(weird.parsed.thought.length, 200);
  assert.equal(weird.parsed.mood, 'calm');
  assert.equal(weird.parsed.utterance_response.reason.length, 140);
  assert.equal(weird.parsed.say.length, 80);
  assert.equal(weird.parsed.memory.length, 200);
  assert.ok(weird.rejectedActions.some((r) => r.skill === 'fly_to_moon'));
  assert.ok(weird.rejectedActions.some((r) => r.skill === 'walk_to' && r.reason === 'target_in_water'));
  const waitStep = weird.parsed.plan.find((p) => p.skill === 'wait');
  assert.equal(waitStep.args.seconds, 20);
  const waveStep = weird.parsed.plan.find((p) => p.skill === 'wave');
  assert.equal(waveStep.args.side, 'left');
});

test('C1.5 Gemini timeout and HTTP 429 fallback to wander within 1s while keeping creature moving', async () => {
  const env = createWorldEnv('41827');
  const logs = [];
  let fakeNow = 10000;

  const fail429Provider = createGeminiProvider({
    fetchImpl: async () => new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 }),
  });

  const cortex = createCortex({
    seed: '41827',
    controller: env.controller,
    executor: env.executor,
    terrain: env.terrain,
    placement: env.placement,
    summits: env.summits,
    providerMode: 'gemini',
    providers: { gemini: fail429Provider },
    nowFn: () => fakeNow,
    onLog: (e) => logs.push(e),
  });

  const t0 = Date.now();
  const res429 = await cortex.requestTrigger('heartbeat');
  const elapsedMs = Date.now() - t0;
  assert.equal(res429.fallback, true);
  assert.ok(elapsedMs < 1000);
  assert.ok(logs.some((l) => l.badge === 'RULE' && l.text.includes('cortex unavailable, roaming')));
  assert.equal(env.executor.getActiveSkill()?.name, 'wander');

  // Step 2s and confirm creature is moving
  const startPos = { ...env.controller.getTelemetry().position };
  stepSim(env.controller, env.executor, 2.0);
  const endPos = env.controller.getTelemetry().position;
  assert.ok(Math.hypot(endPos.x - startPos.x, endPos.z - startPos.z) > 0.4);

  // Check abort timeout path with short timeout
  const timeoutProvider = createGeminiProvider({
    timeoutMs: 40,
    fetchImpl: (_url, opts) =>
      new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      }),
  });
  fakeNow += 60000;
  const cortexTimeout = createCortex({
    seed: '41827',
    controller: env.controller,
    executor: env.executor,
    terrain: env.terrain,
    placement: env.placement,
    summits: env.summits,
    providerMode: 'gemini',
    providers: { gemini: timeoutProvider },
    nowFn: () => fakeNow,
    onLog: (e) => logs.push(e),
  });
  const resTo = await cortexTimeout.requestTrigger('heartbeat');
  assert.equal(resTo.fallback, true);
  assert.ok(resTo.reason.includes('timeout'));
});

test('C1.6 Rate limiter (<=6/min) and sessionCap hold under rapid stress', async () => {
  const env = createWorldEnv('41827');
  let providerCalls = 0;
  let fakeNow = 100000;
  const countingProvider = {
    name: 'mock',
    async requestDecision() {
      providerCalls++;
      return {
        rawObject: {
          thought: 'Stress check wait.',
          mood: 'calm',
          utterance_response: { utterance_id: null, decision: 'not_addressed', reason: 'stress' },
          plan: [{ skill: 'wait', args: { seconds: 1 } }],
        },
        latencyMs: 1,
      };
    },
  };

  const cortex = createCortex({
    seed: '41827',
    controller: env.controller,
    executor: env.executor,
    terrain: env.terrain,
    placement: env.placement,
    summits: env.summits,
    providerMode: 'mock',
    providers: { mock: countingProvider },
    rateLimitPerMin: 6,
    sessionCap: 8,
    nowFn: () => fakeNow,
  });

  // 10 calls within same minute -> only 6 hit provider
  for (let i = 0; i < 10; i++) {
    fakeNow += 500;
    await cortex.requestTrigger('heartbeat');
  }
  assert.equal(providerCalls, 6);

  // Advance 61s, try 5 more -> sessionCap of 8 stops further provider calls (6 + 2 = 8)
  fakeNow += 61000;
  for (let i = 0; i < 5; i++) {
    fakeNow += 500;
    await cortex.requestTrigger('heartbeat');
  }
  assert.equal(providerCalls, 8);
});

test('C1.7 Mock cortex refuses "walk into the sea" cleanly and accepts "wave at me"', async () => {
  const env = createWorldEnv('41827');
  const logs = [];
  const cortex = createCortex({
    seed: '41827',
    controller: env.controller,
    executor: env.executor,
    terrain: env.terrain,
    placement: env.placement,
    summits: env.summits,
    providerMode: 'mock',
    onLog: (e) => logs.push(e),
  });
  // Attach event forwarder
  const origExec = createSkillExecutor({
    controller: env.controller,
    terrain: env.terrain,
    placement: env.placement,
    summits: env.summits,
    seed: '41827',
    onEvent: (ev) => c2.handleExecutorEvent(ev),
  });
  const c2 = createCortex({
    seed: '41827',
    controller: env.controller,
    executor: origExec,
    terrain: env.terrain,
    placement: env.placement,
    summits: env.summits,
    providerMode: 'mock',
    onLog: (e) => logs.push(e),
  });

  const refuseRes = await c2.submitUtterance('walk into the sea', { x: 10, z: 10 });
  assert.equal(refuseRes.ok, true);
  assert.equal(refuseRes.decision.utterance_response.decision, 'refuse');
  assert.equal(origExec.getActiveSkill(), null);
  assert.ok(logs.some((l) => l.badge === 'RULE' && l.text.includes('Instant attention cue')));
  assert.ok(logs.some((l) => l.badge === 'MODEL' && l.text.includes('[refuse:')));

  const acceptRes = await c2.submitUtterance('wave at me', { x: 10, z: 10 });
  assert.equal(acceptRes.ok, true);
  assert.equal(acceptRes.decision.utterance_response.decision, 'accept');
  stepSim(env.controller, origExec, 4.5);
  const outcomes = origExec.getLastOutcomes();
  assert.ok(outcomes.some((o) => o.skill === 'wave' && o.status === 'done'));
});

test('C1.8 10-minute simulated mock run passes skill & mood diversity (<70% walk/wander) with 0 violations', async () => {
  const env = createWorldEnv('41827');
  let simMs = 0;
  let cRef = null;
  const executor = createSkillExecutor({
    controller: env.controller,
    terrain: env.terrain,
    placement: env.placement,
    summits: env.summits,
    seed: '41827',
    onEvent: (ev) => cRef?.handleExecutorEvent(ev),
  });
  cRef = createCortex({
    seed: '41827',
    controller: env.controller,
    executor,
    terrain: env.terrain,
    placement: env.placement,
    summits: env.summits,
    providerMode: 'mock',
    rateLimitPerMin: 20,
    sessionCap: 200,
    heartbeatMinS: 12,
    heartbeatMaxS: 16,
    nowFn: () => simMs,
  });

  await cRef.requestTrigger('startup');
  let maxViol = 0;
  const dt = 1 / 30;
  const steps = 600 * 30; // 10 minutes simulated
  for (let i = 0; i < steps; i++) {
    simMs += dt * 1000;
    cRef.step(dt);
    executor.step(dt);
    env.controller.step(dt);
    if (i % 15 === 0) {
      await Promise.resolve(); // flush microtasks for async mockProvider
    }
    const v = env.controller.getTelemetry().jointViolations;
    if (v > maxViol) maxViol = v;
  }

  const div = cRef.getDiversityReport();
  assert.equal(maxViol, 0, 'Joint limit violated during 10-min run');
  assert.ok(div.totalSkillRuns >= 15, `Too few skills executed: ${div.totalSkillRuns}`);
  assert.ok(div.distinctSkills >= 6, `Too few distinct skills (${div.distinctSkills}): ${JSON.stringify(div.skillCounts)}`);
  assert.ok(div.walkWanderShare < 0.70, `Walk/wander share too high (${div.walkWanderShare}): ${JSON.stringify(div.skillCounts)}`);
  assert.ok(div.moodChanges >= 3, `Expected >= 3 mood transitions, got ${div.moodChanges}`);
  console.log(`C1.8 mock 10m diversity: runs=${div.totalSkillRuns}, distinct=${div.distinctSkills}, walkWanderShare=${(div.walkWanderShare * 100).toFixed(1)}%, moodChanges=${div.moodChanges}, counts=${JSON.stringify(div.skillCounts)}`);
});
