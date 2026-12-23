import { closureDigest, isPinnedImage, KEY_SHAPE, readRoomsRunner, RUNNER_LABEL } from '../runner-profile/rooms-config.ts';
import type { ProjectPolicy } from '../domain/types.ts';
import type { DoctorItem, DoctorProbes } from './types.ts';

/**
 * The rooms runner profile (docs/ISOLATION.md, "Rooms profile"): is it configured, and could it start here? Reported when the project's runner IS the rooms
 * launcher, and silent otherwise (a project on the Docker profile or on its own runner has nothing to say about rooms).
 *
 * Read-only: it asks the docker CLI two local questions (the daemon answers; are the two images present), reads the launcher's source to compare the closure
 * pin, and checks whether the key variable is set. It never starts a room, never pulls, and never prints the key: only the variable's NAME and "set" or "not
 * set". A `warn`, never `blocked` and never `blocksMaker`: the launcher itself refuses to run without the key or an image, which is the enforcement; doctor
 * tells the owner first. "Usable" here means these preconditions hold, not that a maker works in the room (the claude runtime is UNVERIFIED, Gate 0).
 */
export async function roomsItem(opts: {
  policy: ProjectPolicy; env: Record<string, string | undefined>; platform: string; probes: Pick<DoctorProbes, 'probeDocker' | 'probeDockerImage'>;
}): Promise<DoctorItem | null> {
  const reading = readRoomsRunner(opts.policy.runner);
  if (reading.kind === 'other') return null;
  const warn = (message: string, repair: string): DoctorItem => ({ id: 'rooms-profile', stage: 'runner', status: 'warn', message, repair });
  if (reading.kind === 'invalid') {
    return warn(`Rooms profile: the runner block names the rooms launcher but its arguments are not valid (${reading.problems.join('; ')}). The launcher will refuse to start.`, 'Regenerate the block with "arcfactory runner-profile rooms" and put it in .arcfactory/project.json.');
  }
  const c = reading.config;
  const problems: string[] = [];
  const facts: string[] = [];

  const docker = await opts.probes.probeDocker(opts.env);
  if (docker === null) problems.push('docker is not reachable (the docker CLI is missing or the daemon is not running)');
  else facts.push(`docker ${docker.version}`);

  if (docker !== null) {
    for (const [what, image] of [['room image', c.image], ['gate image', c.gateImage]] as const) {
      if (await opts.probes.probeDockerImage(image, opts.env)) facts.push(`${what} ${image} present`);
      else problems.push(`${what} ${image} is not present locally (nothing here pulls; build or pull it yourself)`);
    }
  }

  const key = opts.env[c.keyEnv];
  if (key === undefined || key === '') problems.push(`the key variable ${c.keyEnv} is not set in this environment (the launcher refuses to run without it)`);
  else if (!KEY_SHAPE.test(key)) problems.push(`the key variable ${c.keyEnv} is set but is not a usable key (the value is not shown)`);
  else facts.push(`key variable ${c.keyEnv} set (value not shown)`);

  try {
    if (closureDigest(reading.launcher) === c.closure) facts.push('launcher pin current');
    else problems.push('the launcher source no longer matches the --closure pin in the block (arcFactory was updated or edited)');
  } catch (e) {
    problems.push(`the launcher cannot be read to check its pin: ${(e as Error).message}`);
  }

  for (const [what, image] of [['room image', c.image], ['gate image', c.gateImage]] as const) {
    if (!isPinnedImage(image)) problems.push(`the ${what} ${image} is a tag, so the launcher will refuse to run it (a rebuilt or repointed tag would keep a boundary receipt valid); pin it by id with "arcfactory runner-profile rooms ... --resolve-images", put the new block in the recipe and measure again`);
  }

  const notes: string[] = [];
  if (opts.platform !== 'linux') notes.push(`The rooms profile was measured on Linux only; this is ${opts.platform}.`);
  notes.push('A usable rooms profile is not a measured boundary (see the boundary line) and says nothing about a real claude runtime (UNVERIFIED).');
  notes.push(`If a run was killed, "node ${reading.launcher} --sweep" removes the rooms it left (label ${RUNNER_LABEL.key}=${RUNNER_LABEL.value}).`);

  if (problems.length === 0) return { id: 'rooms-profile', stage: 'runner', status: 'ok', message: `Rooms profile configured and usable here: ${facts.join('; ')}. ${notes.join(' ')}` };
  return warn(`Rooms profile configured but not usable here yet: ${problems.join('; ')}.${facts.length > 0 ? ` In place: ${facts.join('; ')}.` : ''} ${notes.join(' ')}`, 'Fix what is listed (build the images, export the key variable, regenerate the block with "arcfactory runner-profile rooms"), then run "arcfactory doctor" again.');
}
