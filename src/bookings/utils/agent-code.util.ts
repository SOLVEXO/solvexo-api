/* eslint-disable prettier/prettier */
/** Letters and digits only, upper case, so "ali-travel 7" and "ALITRAVEL7" are the same code. */
export function normalizeAgentCode(raw: unknown): string {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
}

export function isValidAgentCode(code: string): boolean {
  return code.length >= 4 && code.length <= 16;
}

/** A starting code from the agent's name plus a short random tail ("ALIT" + "4K7"). */
export function suggestAgentCode(name: string, random: () => number = Math.random): string {
  const head = normalizeAgentCode(name).replace(/[0-9]/g, '').slice(0, 5).padEnd(3, 'X');
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let tail = '';
  for (let i = 0; i < 3; i++) tail += alphabet[Math.floor(random() * alphabet.length)];
  return head + tail;
}

/** Commission on what the completed bookings were worth, rounded to cents. */
export function agentCommission(value: number, percent: number): number {
  return Math.round(((Number(value) || 0) * (Number(percent) || 0)) ) / 100;
}
