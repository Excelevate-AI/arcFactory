// Adapted from VeriFact (MIT, same author). See NOTICE.

/** An expected, user-facing refusal or failure in the room layer. */
export class RoomError extends Error {
  override readonly name = 'RoomError';
}
