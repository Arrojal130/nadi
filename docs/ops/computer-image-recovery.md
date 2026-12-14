# Restore the Computer's previous-good image

Use this only on a canonical Nadi Computer after a newer image committed and Nadi already removed its predecessor container. This is not a migration or recovery procedure for a legacy Computer, image, or pin. Nadi recognizes those resources for lookup only and refuses the first Rebuild before staging or stopping them. If **Needs attention** reports an unfinished switch or an uncertain Docker result, settle and reconcile those exact handles first. **Recreate** does not select an older image.

**Port 12100:** an image from before 12100 became an ordinary app port starts its own built-in homepage there and ignores `launch/12100.json`. An app enrolled on 12100 will not come back after restoring such an image: move it to 12101–12109 first.

1. In Settings → Computer, identify the Computer, its current container ID (also returned by the owner-only `GET /api/computer` as `containerId`), and the **Previous-good image** SHA-256 ID. Confirm you want that exact image, and that swapping images is compatible with the data currently in the volumes and mounted folders. This does **not** undo file writes or browser changes. A pre-Camofox image uses Chromium on the Computer and leaves the separate Camofox checkpoints in the home volume. Back up the volume before switching; an image rollback cannot restore sign-ins. Use Chromium as a workaround on Docker Desktop, where this recovery procedure is not supported. Stop new work; stop Nadi with its existing launcher/supervisor, ensure no other process will operate on this Computer, and follow the project's stopped-backup policy before the switch. Keep Nadi offline through step 2. The Computer's container itself can stay up until the procedure stops it.
2. From Nadi's checkout, with its dependencies and Node 26, set the three variables below and run the block. If you use Apps ports (`NADI_COMPUTER_APP_NETWORK`), also export `NADI_COMPUTER_APP_NETWORK` or leave the current container attached to its internal Apps bridge; the block attaches and verifies the bridge before committing. This procedure supports the standard two-volume layout on the local default rootful Docker engine only. Do not guess or hand-substitute another image, volume or folder. The block preflights the retained image in an isolated container, requires the same runtime signature, and tests live mount access and the exact candidate's pi-env without using the browser profile. Do not rerun blindly after an error: see below.

```bash
export NADI_RESTORE_CONTAINER='<canonical Computer name; default nadi-computer>'
export NADI_RESTORE_CURRENT='<full current container ID>'
export NADI_RESTORE_IMAGE='sha256:<full previous-good image ID>'
```

<!-- computer-image-restore:start -->

```bash
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Connection } from '@earendil-works/pi-env';
import { Computer, dockerCommand } from './src/server/nadi/computer/computer.ts';
import { bindKey, existingBindArgs, localBindEngine, mountedBinds } from './src/server/nadi/computer/computer-binds.ts';
import { ComputerImages, IMAGE_ID } from './src/server/nadi/computer/computer-image.ts';
import { ComputerPreflight, COMPUTER_RESTRICTIONS, configuredComputerZone, restoredDesktopArgs, trustedExec } from './src/server/nadi/computer/computer-preflight.ts';

const name = process.env.NADI_RESTORE_CONTAINER;
const currentId = process.env.NADI_RESTORE_CURRENT;
const target = process.env.NADI_RESTORE_IMAGE;
assert.match(name ?? '', /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
assert.match(currentId ?? '', /^[a-f0-9]{64}$/);
assert.match(target ?? '', IMAGE_ID);
const host = process.env.NADI_DOCKER_HOST ?? process.env.NOID_DOCKER_HOST;
const docker = dockerCommand('docker');
assert.ok(await localBindEngine(docker, Boolean(host)));
assert.equal(await docker(['context', 'show']), 'default');
const images = new ComputerImages(name, docker);
const preflight = new ComputerPreflight(name, docker);
const previous = `${name}-previous`;
const candidate = `${name}-candidate`;
const inspect = async (ref) => JSON.parse(await docker(['inspect', '--type', 'container', '--format',
    '{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Image}},"state":{{json .State.Status}},"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}},"networks":{{json .NetworkSettings.Networks}}}', ref]));
const absent = (ref) => assert.rejects(inspect(ref), /^(?:Error: )?(?:Error response from daemon: )?No such (container|object)\b/i);
const mountIds = (mounts) => mounts.map((m) => JSON.stringify([m.Type, m.Name, m.Source, m.Destination, m.Driver, m.RW, m.Propagation])).sort();

await absent(previous);
await absent(candidate);
await preflight.noScratch();
const old = await inspect(name);
assert.equal(old.id, currentId);
assert.ok(['created', 'exited', 'running'].includes(old.state));
assert.match(old.image, IMAGE_ID);
assert.notEqual(old.image, target);
assert.equal(old.labels['nadi.computer'], '1');
assert.ok(!Object.hasOwn(old.labels, 'noid.computer'));
assert.equal(old.labels['nadi.computer.previous-good'], target);
await images.verifyPin(target, { forWrite: true });
const pinned = await images.describe(target);
const applied = await images.describe(old.image);
assert.equal(pinned?.id, target);
assert.equal(applied?.id, old.image);
assert.ok(!pinned.legacy && !applied.legacy);

const binds = mountedBinds(old.mounts);
const digest = binds.length ? createHash('sha256').update(bindKey(binds)).digest('hex') : undefined;
assert.equal(old.labels['nadi.computer.binds'], digest);
const named = [[`${name}-home`, '/home/nadi'], [`${name}-linuxbrew`, '/home/linuxbrew']];
assert.equal(old.mounts.length, binds.length + named.length);
for (const [volume, path] of named) {
    const mount = old.mounts.find((m) => m.Destination === path);
    assert.ok(mount?.Type === 'volume' && mount.Name === volume && mount.Driver === 'local' && mount.RW);
    assert.equal(await docker(['volume', 'inspect', '--format', '{{.Driver}}', volume]), 'local');
}
async function volumeUsers(expected) {
    for (const [volume] of named) {
        assert.equal(await docker(['ps', '--no-trunc', '--filter', `volume=${volume}`, '--format', '{{.ID}}']), expected);
    }
}
async function handshake(id) {
    const connection = new Connection({ command: ['docker', ...trustedExec(id, ['/opt/pi-env/pi-env'], true)] });
    try {
        await connection.info(AbortSignal.timeout(5000));
        return true;
    } finally {
        connection.close();
    }
}
const signature = await preflight.check(target, handshake);
assert.ok(signature && signature === await preflight.signature(old.image), 'retained image readiness or ABI did not match');
const zone = await configuredComputerZone(docker, currentId);
const appNetwork = process.env.NADI_COMPUTER_APP_NETWORK?.trim();
const inspectNetwork = async (net) => {
    const info = JSON.parse(await docker(['network', 'inspect', '--format', '{"Id":{{json .Id}},"Driver":{{json .Driver}},"Internal":{{json .Internal}}}', net]));
    assert.ok(info && typeof info.Driver === 'string' && typeof info.Internal === 'boolean', `docker network inspect returned invalid JSON for ${net}`);
    return info;
};
const bridges = new Map();
if (appNetwork) {
    const info = await inspectNetwork(appNetwork);
    assert.ok(info.Internal && info.Driver === 'bridge' && /^[a-f0-9]{64}$/.test(info.Id ?? ''), `configured app bridge ${appNetwork} is missing or not an internal bridge`);
    bridges.set(appNetwork, info.Id);
}
for (const net of Object.keys(old.networks ?? {})) {
    if (net === 'bridge' || net === 'host' || net === 'none' || bridges.has(net)) continue;
    const info = await inspectNetwork(net);
    if (info.Driver !== 'bridge' || !info.Internal) continue;
    assert.match(info.Id ?? '', /^[a-f0-9]{64}$/, `internal bridge ${net} did not report a valid ID`);
    bridges.set(net, info.Id);
}
assert.equal((await inspect(name)).id, currentId);
await images.verifyPin(target, { forWrite: true });
if (old.state === 'running') {
    await new Computer({ container: name, docker: "docker", dockerHost: "" }, docker)
        .confirmNoCamofoxWriter(currentId);
}
await volumeUsers(old.state === 'running' ? currentId : '');
const candidateId = await docker(['create', '--name', candidate, '--pull=never', '--user', '1000:1000',
    '--label', 'nadi.computer=1', '--label', 'nadi.computer.staged=1', '--label', 'nadi.computer.operator-restored=1',
    '--label', `nadi.computer.replaces=${currentId}`, '--label', `nadi.computer.previous-good=${old.image}`,
    ...(digest ? ['--label', `nadi.computer.binds=${digest}`] : []),
    ...COMPUTER_RESTRICTIONS, ...zone.flatMap((entry) => ['--env', entry]),
    ...named.flatMap(([volume, path]) => ['--mount', `type=volume,source=${volume},target=${path},volume-nocopy`]),
    ...existingBindArgs(binds), ...restoredDesktopArgs(target)]);
const made = await inspect(candidate);
assert.equal(made.id, candidateId);
assert.equal(made.image, target);
assert.equal(made.state, 'created');
assert.deepEqual(mountIds(made.mounts), mountIds(old.mounts));
for (const [net, netId] of bridges) {
    await docker(['network', 'connect', '--alias', 'nadi-computer', netId, candidateId]);
    assert.ok(Object.hasOwn((await inspect(candidate)).networks ?? {}, net), `candidate did not attach to ${net}`);
}
if (old.state === 'running') await docker(['stop', '--time', '10', currentId]);
assert.ok(['created', 'exited'].includes((await inspect(currentId)).state));
await volumeUsers('');
await docker(['rename', currentId, previous]);
await docker(['start', candidateId]);
const running = await inspect(candidate);
assert.equal(running.id, candidateId);
assert.equal(running.state, 'running');
assert.deepEqual(mountIds(running.mounts), mountIds(old.mounts));
for (const net of bridges.keys()) {
    assert.ok(Object.hasOwn(running.networks ?? {}, net), `running candidate lost ${net}`);
}
for (const mount of made.mounts) {
    for (const mode of mount.RW ? ['-r', '-x', '-w'] : ['-r', '-x']) {
        await docker(trustedExec(candidateId, ['/usr/bin/test', mode, mount.Destination]));
    }
}
await handshake(candidateId);
await volumeUsers(candidateId);
assert.equal((await inspect(previous)).id, currentId);
await absent(name);
await docker(['rename', candidateId, name]); // Commit. Keep the stopped predecessor and both image IDs.
assert.equal((await inspect(name)).id, candidateId);
console.log(`Restored ${candidateId} from ${target}; predecessor ${currentId} remains for Nadi to reconcile.`);
JS
```

<!-- computer-image-restore:end -->

3. Reopen the same Nadi checkout. Start Computer or use a harmless read from a Computer tool. Nadi verifies the committed names, rotates the previous-good ref to the displaced image, and then removes the stopped predecessor. Verify the restored immutable ID in Settings and check real tool access plus expected current files. The restored Computer shows that automatic image replacement is paused. Restart and same-image Recreate keep that hold; a successful explicit **Rebuild with saved list** clears it.

On any error, leave all volumes, images and container handles in place. Keep Nadi offline until Docker has settled and you can account for the exact inspected IDs. If the restore candidate never acquired the canonical name and the handles are settled and consistent, Nadi's normal reopen uses the original Computer rather than promoting the staged restore. If the canonical name already points to the restored ID, do not reverse it blindly; reopen to finish the committed switch. If neither state can be established, stop and reconcile before retrying. Never force-remove or prune to resolve this procedure.
