const conversationReservations = new Map<string, symbol>();

export interface PilotActionReservation {
  readonly token: symbol;
  readonly conversationId: string;
  release(): void;
}

export const reservePilotAction = (params: {
  conversationId: string;
}): PilotActionReservation => {
  if (conversationReservations.has(params.conversationId)) {
    throw new Error('A Pilot action is already running for this conversation.');
  }

  const token = Symbol('pilot-action');
  conversationReservations.set(params.conversationId, token);
  let released = false;

  const { conversationId } = params;
  return {
    token,
    conversationId,
    release: () => {
      if (released) return;
      released = true;
      if (conversationReservations.get(conversationId) === token) {
        conversationReservations.delete(conversationId);
      }
    },
  };
};

export const assertPilotConversationActionAllowed = (
  conversationId: string,
  token?: symbol,
): void => {
  const reservation = conversationReservations.get(conversationId);
  if (reservation && reservation !== token) {
    throw new Error('This conversation is being changed from Macro Pilot.');
  }
};

export const assertPilotReservationCurrent = (
  reservation: PilotActionReservation,
): void => {
  if (conversationReservations.get(reservation.conversationId) !== reservation.token) {
    throw new Error('The Pilot action reservation expired.');
  }
};
