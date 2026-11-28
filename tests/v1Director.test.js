import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';

import { generateTerrain } from '../core/terrain.js';
import { generatePlacement } from '../core/placement.js';
import { createCreatureController } from '../core/body/gait.js';
import { createSkillExecutor } from '../core/body/skills/executor.js';
import { createCortex } from '../core/cortex/cortex.js';
import { createPhysicsWorld } from '../core/physics/world.js';
import { createObjectSpawner } from '../core/objects/spawner.js';
import {
  createDirector,
  getMockDirectorResponse,
  validateDirectorOutput,
} from '../core/director/director.js';
import { createSpeechController, SPEECH_STATES } from '../render/voice/speechInput.js';

const skeletonData = JSON.parse(
  await fs.readFile(new URL('../assets/body/skeleton_core.json', import.meta.url), 'utf8')
);

async function createV1Env(seed = '41827') {
  const terrain = generateTerrain({ seed, segments: 256, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const mc = terrain.features?.meadowCenter ?? { x: 0, z: 0 };
  const spawn = placement.navigation.findNearestWalkable(mc.x, mc.z, 30) ?? { x: 0, z: 0 };
  const summits = placement.navigation.findSummits(spawn, { allowScramble: true });

  const physicsWorld = createPhysicsWorld({
    seed,
    heightAccess: terrain.heightAccess,
    objects: placement.objects,
    creatureSpawn: spawn,
  });
  await physicsWorld.init({
    seed,
    terrain,
    heightAccess: terrain.heightAccess,
    objects: placement.objects,
    creatureSpawn: spawn,
  });

  const controller = createCreatureController(skeletonData, {
    waterLevel: terrain.waterLevel,
    worldSize: terrain.worldSize,
    sampleHeight: terrain.sampleHeight,
    slopeDegreesAt: terrain.slopeDegreesAt,
    navigation: placement.navigation,
    obstacles: placement.objects,
    allowScramble: true,
    physicsResolver: (req) => physicsWorld.resolveCreatureMovement(req),
  }, { seed, x: spawn.x, z: spawn.z, heading: 0, allowScramble: true });

  const logs = [];
  const executor = createSkillExecutor({
    controller,
    terrain,
    placement,
    summits,
    seed,
    onEvent: (ev) => {
      if (cortex) cortex.handleExecutorEvent(ev);
    },
  });

  const cortex = createCortex({
    seed,
    controller,
    executor,
    terrain,
    placement,
    physics: physicsWorld,
    summits,
    providerMode: 'mock',
    rateLimitPerMin: 120,
    sessionCap: 200,
    onLog: (entry) => logs.push(entry),
  });

  const spawner = createObjectSpawner({
    seed,
    physicsWorld,
    heightAccess: terrain.heightAccess,
    objectsList: placement.objects,
    getCreatureState: () => controller.getTelemetry(),
    onEvent: (ev) => {
      if (ev.type === 'object_activated') {
        logs.push({ badge: 'WORLD', text: `Activated ${ev.name}`, detail: ev });
      }
    },
  });

  return { terrain, placement, spawn, summits, physicsWorld, controller, executor, cortex, spawner, logs };
}

test('V1.1 Routing table over all 12 required mock phrases and strict rejection of invalid director outputs', async () => {
  const cases = [
    { phrase: 'piano drops near you', intent: 'both', arch: 'piano', drop: true },
    { phrase: 'here is a shovel', intent: 'both', arch: 'shovel', drop: false },
    { phrase: 'make a big crate appear', intent: 'world_event', arch: 'crate', drop: false },
    { phrase: 'go to the highest hill', intent: 'address_creature', arch: null },
    { phrase: 'wave at me', intent: 'address_creature', arch: null },
    { phrase: 'are you tired', intent: 'chat', arch: null },
    { phrase: 'jump', intent: 'address_creature', arch: null },
    { phrase: 'sit down', intent: 'address_creature', arch: null },
    { phrase: 'dig a hole', intent: 'address_creature', arch: null },
    { phrase: 'put the lantern on the bench', intent: 'address_creature', arch: null },
    { phrase: 'walk into the sea', intent: 'address_creature', arch: null },
    { phrase: 'a boulder falls on you', intent: 'both', arch: 'boulder', drop: true },
  ];

  for (const c of cases) {
    const raw = getMockDirectorResponse(c.phrase);
    const checked = validateDirectorOutput(raw);
    assert.equal(checked.ok, true, `Mock output failed schema validation for "${c.phrase}": ${checked.reason}`);
    assert.equal(checked.parsed.intent, c.intent, `Expected intent=${c.intent} for "${c.phrase}", got ${checked.parsed.intent}`);
    assert.ok(checked.parsed.creature_message && checked.parsed.creature_message.length <= 140);
    if (c.arch) {
      assert.equal(checked.parsed.world.spawn.length, 1, `Expected 1 spawn for "${c.phrase}"`);
      assert.equal(checked.parsed.world.spawn[0].archetype, c.arch);
      if (c.drop) {
        assert.equal(checked.parsed.world.spawn[0].spawn.mode, 'drop');
      } else {
        assert.equal(checked.parsed.world.spawn[0].spawn.mode, 'materialize');
      }
    } else {
      assert.equal(checked.parsed.world.spawn.length, 0, `Expected 0 spawns for "${c.phrase}"`);
    }
  }

  // Ambiguous gibberish -> unclear with no guesses
  const unclear = validateDirectorOutput(getMockDirectorResponse('zqxx blorp vvv'));
  assert.equal(unclear.ok, true);
  assert.equal(unclear.parsed.intent, 'unclear');
  assert.equal(unclear.parsed.world.spawn.length, 0);
  assert.equal(unclear.parsed.creature_message, null);

  // Invalid outputs rejected with zero side effects
  const env = await createV1Env('41827');
  const invalidPayloads = [
    'not json {',
    { intent: 'hack_world', world: { spawn: [], despawn: [] }, reason: 'bad' },
    { intent: 'world_event', world: { spawn: [{ name: 'bad', parts: [] }], despawn: [] }, reason: 'empty parts' },
    { intent: 'world_event', world: { spawn: [], despawn: [] }, creature_message: null, reason: '' },
  ];

  let idx = 0;
  const director = createDirector({
    spawner: env.spawner,
    cortex: env.cortex,
    getProviderMode: () => 'gemini',
    fetchRemoteDirector: async () => invalidPayloads[idx++],
    onLog: (entry) => env.logs.push(entry),
  });

  const beforeBodies = env.physicsWorld.debugSnapshot().bodyCount;
  for (let i = 0; i < invalidPayloads.length; i++) {
    const res = await director.processUtterance('spawn something', { strictRemote: true });
    assert.equal(res.ok, false);
    assert.equal(res.rejected, true);
    assert.equal(res.spawnedIds.length, 0);
  }
  assert.equal(env.spawner.getActiveIds().length + env.spawner.getPendingIds().length, 0);
  assert.equal(env.physicsWorld.debugSnapshot().bodyCount, beforeBodies);
});

test('V1.2 Injected-transcript end-to-end: piano drop + WORLD log + cortex event, hill climb non-spawn, Director OFF toggle', async () => {
  const env = await createV1Env('41827');
  const director = createDirector({
    spawner: env.spawner,
    cortex: env.cortex,
    getProviderMode: () => 'mock',
    onLog: (entry) => env.logs.push(entry),
  });

  // 1. Injected piano drop transcript
  const r1 = await director.processUtterance('a piano drops from the sky near you', {
    source: 'injected',
    confidence: 0.94,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.spawnedIds.length, 1);
  const pianoId = r1.spawnedIds[0];

  // Step physics & spawner through shimmer (0.6s) + fall & settle (4.0s)
  const pendingRec = env.spawner.getRecord(pianoId);
  assert.ok(pendingRec, 'Piano pending record missing');
  const spawnXZ = { x: pendingRec.position.x, z: pendingRec.position.z };

  for (let s = 0; s < Math.ceil(4.5 / (1 / 60)); s++) {
    env.executor.step(1 / 60);
    env.controller.step(1 / 60);
    env.physicsWorld.step(1 / 60);
    env.spawner.step(1 / 60);
  }

  const pianoTr = env.physicsWorld.getTransform(pianoId);
  assert.ok(pianoTr, 'Piano dynamic rigid body should exist after shimmer');
  const dropOffset = Math.hypot(pianoTr.position.x - spawnXZ.x, pianoTr.position.z - spawnXZ.z);
  assert.ok(dropOffset < 2.0, `Expected piano drop offset <= 2m, got ${dropOffset.toFixed(3)}m`);

  // Verify strict log ordering: USER -> WORLD -> PERCEPT -> MODEL -> ACTION
  const badges = env.logs.map((l) => l.badge);
  const iUser = badges.indexOf('USER');
  const iWorld = badges.indexOf('WORLD');
  const iPercept = badges.indexOf('PERCEPT');
  const iModel = badges.indexOf('MODEL');
  const iAction = badges.indexOf('ACTION');
  assert.ok(iUser >= 0 && iWorld > iUser && iPercept > iWorld && iModel > iPercept && iAction > iModel,
    `Log badge ordering broken: ${JSON.stringify(badges)}`);

  // Verify cortex perception report received overseer event with utteranceId
  const insp = env.cortex.getInspectorState();
  const hasOverseerEvent = insp.lastRequest?.report?.recent_events?.some(
    (e) => e.type === 'overseer' && e.utterance_id === r1.utteranceId
  ) || insp.lastRequest?.pendingUtterance?.id === r1.utteranceId;
  assert.ok(hasOverseerEvent, 'Creature perception report missing overseer utterance event');

  // 2. "go to the highest hill" -> zero spawn + cortex decision
  const logStart = env.logs.length;
  const bodiesBeforeHill = env.spawner.getActiveIds().length + env.spawner.getPendingIds().length;
  const r2 = await director.processUtterance('go to the highest hill', { source: 'injected' });
  assert.equal(r2.ok, true);
  assert.equal(r2.spawnedIds.length, 0);
  assert.equal(env.spawner.getActiveIds().length + env.spawner.getPendingIds().length, bodiesBeforeHill);
  assert.equal(r2.cortexResult?.ok, true);
  assert.equal(r2.cortexResult?.decision?.utterance_response?.decision, 'accept');
  const hillBadges = env.logs.slice(logStart).map((l) => l.badge);
  assert.equal(hillBadges.includes('WORLD'), false, 'go to the highest hill should not log WORLD');
  assert.ok(hillBadges.includes('MODEL') && hillBadges.includes('ACTION'));

  // 3. "walk into the sea" -> autonomous refusal + zero spawns
  const r3 = await director.processUtterance('walk into the sea', { source: 'injected' });
  assert.equal(r3.ok, true);
  assert.equal(r3.spawnedIds.length, 0);
  assert.equal(r3.cortexResult?.decision?.utterance_response?.decision, 'refuse');

  // 4. Director toggle OFF -> even "make a big crate appear" yields zero world spawns
  director.setEnabled(false);
  const r4 = await director.processUtterance('make a big crate appear', { source: 'typed' });
  assert.equal(r4.ok, true);
  assert.equal(r4.directorEnabled, false);
  assert.equal(r4.spawnedIds.length, 0);
  assert.equal(env.spawner.getActiveIds().length + env.spawner.getPendingIds().length, bodiesBeforeHill);
});

test('V1.3 Caps under 20 rapid utterances, offline RULE fallback, and personality compliance effect', async () => {
  const env = await createV1Env('41827');
  let remoteAttempts = 0;
  let forceOffline = false;
  let fakeNow = 1_700_000_000_000;

  const director = createDirector({
    spawner: env.spawner,
    cortex: env.cortex,
    getProviderMode: () => 'gemini',
    maxCallsPerMin: 6,
    nowFn: () => fakeNow,
    fetchRemoteDirector: async ({ transcript }) => {
      remoteAttempts++;
      if (forceOffline) {
        throw new Error('ECONNREFUSED offline');
      }
      return getMockDirectorResponse(transcript);
    },
    onLog: (entry) => env.logs.push(entry),
  });

  // Fire 20 rapid utterances in the same simulated minute -> maxCallsPerMin=6 must hold strictly
  for (let i = 0; i < 20; i++) {
    const text = i % 2 === 0 ? 'make a big crate appear' : 'wave at me';
    const res = await director.processUtterance(text, { immediatePhysics: true });
    assert.equal(res.ok, true);
    env.spawner.step(0.05);
    env.physicsWorld.step(0.05);
  }

  const counters = director.getCounters();
  assert.equal(counters.totalProcessed, 20);
  assert.equal(remoteAttempts, 6, `Expected remote calls capped at 6/min under 20 rapid utterances, got ${remoteAttempts}`);
  assert.equal(counters.throttledFallbacks, 14);
  const totalBodies = env.spawner.getActiveIds().length + env.spawner.getPendingIds().length;
  assert.ok(totalBodies <= 40, `Dynamic body cap exceeded: ${totalBodies}`);

  // Advance clock by 65s, simulate network offline -> must fall back cleanly with visible RULE notice
  fakeNow += 65_000;
  forceOffline = true;
  const beforeRuleCount = env.logs.filter((l) => l.badge === 'RULE').length;
  const offRes = await director.processUtterance('here is a shovel', { immediatePhysics: true });
  assert.equal(offRes.ok, true);
  assert.equal(offRes.spawnedIds.length, 1);
  const ruleNotices = env.logs.filter((l) => l.badge === 'RULE');
  assert.ok(ruleNotices.length > beforeRuleCount);
  assert.ok(ruleNotices.some((l) => /offline fallback/i.test(l.text)), 'Missing visible RULE offline fallback notice');

  // Personality compliance sweep (low vs high obedience)
  const testCmds = ['wave at me', 'jump', 'sit down', 'go to the highest hill', 'wave at me', 'jump'];
  env.cortex.setPersonality({ obedience: 0.9, fearfulness: 0.1 });
  let highAccepts = 0;
  for (const cmd of testCmds) {
    const out = await director.processUtterance(cmd);
    if (out.cortexResult?.decision?.utterance_response?.decision === 'accept') highAccepts++;
  }
  env.cortex.setPersonality({ obedience: 0.1, fearfulness: 0.2 });
  let lowAccepts = 0;
  for (const cmd of testCmds) {
    const out = await director.processUtterance(cmd);
    if (out.cortexResult?.decision?.utterance_response?.decision === 'accept') lowAccepts++;
  }
  assert.ok(highAccepts > lowAccepts, `Expected higher obedience (${highAccepts}) > lower obedience (${lowAccepts}) compliance`);
});

test('V1.4 Speech controller handles fake SpeechRecognition interim/final/error/end and MediaRecorder transcribe fallback', async () => {
  // 1. Fake Web Speech API test
  const instances = [];
  class FakeSpeechRecognition {
    constructor() {
      this.lang = '';
      this.continuous = false;
      this.interimResults = false;
      this.maxAlternatives = 1;
      this.startedCount = 0;
      this.stoppedCount = 0;
      instances.push(this);
    }
    start() {
      this.startedCount++;
      this.onstart?.();
    }
    stop() {
      this.stoppedCount++;
      this.onend?.();
    }
    abort() {
      this.stoppedCount++;
    }
  }

  const states = [];
  const interims = [];
  const finals = [];
  const errors = [];
  const notices = [];

  const sc = createSpeechController({
    SpeechRecognitionCtor: FakeSpeechRecognition,
    language: 'en-US',
    onStateChange: (st) => states.push(st),
    onInterim: (txt) => interims.push(txt),
    onFinal: (res) => finals.push(res),
    onError: (msg, code) => errors.push({ msg, code }),
    onNotice: (msg) => notices.push(msg),
  });

  assert.equal(sc.getPathKind(), 'web-speech');
  sc.startPushToTalk();
  const rec = instances.at(-1);
  assert.ok(rec);
  assert.equal(rec.startedCount, 1);
  assert.equal(sc.getState(), SPEECH_STATES.LISTENING);
  assert.equal(notices.length, 1); // One-time cloud speech notice emitted

  // Interim event
  rec.onresult({
    resultIndex: 0,
    results: [
      Object.assign([{ transcript: 'piano drops', confidence: 0.5 }], { isFinal: false }),
    ],
  });
  assert.deepEqual(interims.at(-1), 'piano drops');

  // Final event
  rec.onresult({
    resultIndex: 0,
    results: [
      Object.assign([{ transcript: 'piano drops near you', confidence: 0.96 }], { isFinal: true }),
    ],
  });
  assert.equal(finals.length, 1);
  assert.equal(finals[0].transcript, 'piano drops near you');
  assert.equal(finals[0].confidence, 0.96);

  // Stop push-to-talk -> onend -> idle
  sc.stopPushToTalk();
  assert.equal(sc.getState(), SPEECH_STATES.IDLE);

  // Error event (not-allowed) -> error state + clear user message
  sc.startPushToTalk();
  instances.at(-1).onerror({ error: 'not-allowed' });
  assert.equal(sc.getState(), SPEECH_STATES.ERROR);
  assert.equal(errors.length, 1);
  assert.match(errors[0].msg, /denied/i);
  sc.dispose();

  // 2. Fallback path: MediaRecorder -> /api/transcribe when SpeechRecognition unavailable
  let lastRecorder = null;
  class FakeMediaRecorder {
    static isTypeSupported() { return true; }
    constructor(stream, opts) {
      this.stream = stream;
      this.mimeType = opts?.mimeType || 'audio/webm';
      this.state = 'inactive';
      lastRecorder = this;
    }
    start() {
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
      const payload = new Uint8Array(128).fill(7);
      this.ondataavailable?.({ data: { size: payload.length, async arrayBuffer() { return payload.buffer; } } });
      // Provide Blob-compatible chunk in global test
      this.onstop?.();
    }
  }

  // Ensure global Blob works with our fake chunk or use real Blob
  class FakeMediaRecorderRealBlob {
    static isTypeSupported() { return true; }
    constructor(stream, opts) {
      this.stream = stream;
      this.mimeType = opts?.mimeType || 'audio/webm';
      this.state = 'inactive';
      lastRecorder = this;
    }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable?.({ data: new Blob([new Uint8Array(128).fill(5)], { type: 'audio/webm' }) });
      this.onstop?.();
    }
  }

  const fallbackFinals = [];
  const fallbackStates = [];
  const scFallback = createSpeechController({
    SpeechRecognitionCtor: null,
    MediaRecorderCtor: FakeMediaRecorderRealBlob,
    navigatorObj: {
      mediaDevices: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop: () => {} }],
        }),
      },
    },
    fetchImpl: async (url, init) => {
      assert.equal(url, '/api/transcribe');
      const body = JSON.parse(init.body);
      assert.ok(body.audioBase64.length > 32);
      return {
        ok: true,
        status: 200,
        json: async () => ({ transcript: 'wave at me', model: 'gemini-3.5-transcribe' }),
      };
    },
    onStateChange: (s) => fallbackStates.push(s),
    onFinal: (res) => fallbackFinals.push(res),
  });

  assert.equal(scFallback.getPathKind(), 'media-recorder-gemini');
  await scFallback.start();
  assert.equal(scFallback.getState(), SPEECH_STATES.LISTENING);
  lastRecorder.stop();
  // Wait microtask queue for Blob.arrayBuffer + fetch
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fallbackFinals.length, 1);
  assert.equal(fallbackFinals[0].transcript, 'wave at me');
  assert.equal(fallbackFinals[0].path, 'gemini-transcribe');
  assert.ok(fallbackStates.includes(SPEECH_STATES.PROCESSING));
  assert.equal(scFallback.getState(), SPEECH_STATES.IDLE);
  scFallback.dispose();
});
