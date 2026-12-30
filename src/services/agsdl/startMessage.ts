/** A runtime message takes precedence over the entry step's prompt. Send the
 * visible instruction and the user's addition together as a single mission. */
export function composeStartMessage(prompt: string | undefined, message: string): string {
  if (!prompt || prompt.trim() === message.trim()) return message;
  return `${prompt}\n\n${message}`;
}
