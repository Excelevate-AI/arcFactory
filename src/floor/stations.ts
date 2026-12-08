// The line: eight stations in order, and the one table that says where each slice state sits. A state this table does not know is never
// dropped: `placeState` returns 'unplaced' and the page shows it in an explicit lane that says why.

export const STATIONS = ['map', 'ready', 'maker', 'checks', 'checker', 'repair', 'owner_review', 'packet'] as const;
export type StationId = (typeof STATIONS)[number];
export const UNPLACED = 'unplaced';
export type Placement = StationId | typeof UNPLACED;

export interface StationInfo { id: StationId; label: string; blurb: string }

export const STATION_INFO: readonly StationInfo[] = [
  { id: 'map', label: 'Map', blurb: 'In the approved plan, not startable yet' },
  { id: 'ready', label: 'Ready', blurb: 'Could start now, or was refused at the door' },
  { id: 'maker', label: 'Maker', blurb: 'The maker writes a candidate in a private worktree' },
  { id: 'checks', label: 'Checks', blurb: 'Your configured checks run on the exact candidate' },
  { id: 'checker', label: 'Checker', blurb: 'A fresh-context checker reviews the candidate' },
  { id: 'repair', label: 'Repair', blurb: 'A bounded repair after a finding or a failed check' },
  { id: 'owner_review', label: 'Owner review', blurb: 'A person decides, approves or reviews' },
  { id: 'packet', label: 'Packet', blurb: 'The proof packet has been exported' },
];

export type Tone = 'pass' | 'attention' | 'blocked' | 'waiting' | 'active' | 'idle';
export type IconShape = 'check' | 'dot' | 'triangle' | 'hourglass' | 'cross' | 'ring';

/** `@progress`: the slice stopped where its log shows it got to (a cancelled slice sits at the station it was cancelled at). */
const AT_PROGRESS = '@progress';
type Rule = StationId | typeof AT_PROGRESS;

export interface StateInfo { word: string; tone: Tone; icon: IconShape; at: Rule }

/** Every slice state the floor derives. Words are plain, the shape and the word both carry the state (never colour alone). */
export const STATES = {
  not_started: { word: 'Not started', tone: 'idle', icon: 'ring', at: 'map' },
  ready: { word: 'Ready to start', tone: 'idle', icon: 'ring', at: 'ready' },
  refused: { word: 'Refused at the door', tone: 'blocked', icon: 'cross', at: 'ready' },
  making: { word: 'Maker working', tone: 'active', icon: 'dot', at: 'maker' },
  checking: { word: 'Checks running', tone: 'active', icon: 'dot', at: 'checks' },
  stale: { word: 'Evidence is stale', tone: 'attention', icon: 'triangle', at: 'checks' },
  reviewing: { word: 'Checker reviewing', tone: 'active', icon: 'dot', at: 'checker' },
  repairing: { word: 'Repair in progress', tone: 'attention', icon: 'triangle', at: 'repair' },
  repair_cap: { word: 'Stopped: repair limit', tone: 'blocked', icon: 'cross', at: 'repair' },
  failed: { word: 'Failed', tone: 'blocked', icon: 'cross', at: AT_PROGRESS },
  blocked: { word: 'Blocked', tone: 'blocked', icon: 'cross', at: AT_PROGRESS },
  timed_out: { word: 'Out of time', tone: 'blocked', icon: 'cross', at: AT_PROGRESS },
  cancelled: { word: 'Cancelled', tone: 'attention', icon: 'triangle', at: AT_PROGRESS },
  in_progress: { word: 'In progress', tone: 'active', icon: 'dot', at: AT_PROGRESS },
  waiting: { word: 'Waiting for a person', tone: 'waiting', icon: 'hourglass', at: 'owner_review' },
  gate_open: { word: 'Gate open', tone: 'waiting', icon: 'hourglass', at: 'owner_review' },
  ready_for_owner_review: { word: 'Ready for owner review', tone: 'pass', icon: 'check', at: 'owner_review' },
  packet_exported: { word: 'Packet exported', tone: 'pass', icon: 'check', at: 'packet' },
} as const satisfies Record<string, StateInfo>;

export type FloorState = keyof typeof STATES;
export const FLOOR_STATES = Object.keys(STATES) as FloorState[];

export function isFloorState(s: string): s is FloorState { return Object.hasOwn(STATES, s); }

/**
 * The one placement rule. `progress` is the furthest station the slice's log reached (used by the states that stop where they were).
 * A state this version does not know goes to the Unplaced lane, never to a guessed station.
 */
export function placeState(state: string, progress: StationId): Placement {
  if (!isFloorState(state)) return UNPLACED;
  const at = STATES[state].at as Rule;
  return at === AT_PROGRESS ? progress : at;
}
