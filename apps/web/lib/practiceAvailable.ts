export function practiceAvailable(): boolean {
  return process.env.NODE_ENV === 'development' && process.env.DRASIL_SANDBOX === 'true';
}
