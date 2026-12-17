export function capturePublicWebUrls() {
  const keys = ['DRASIL_WEB_PUBLIC_URL', 'NEXT_PUBLIC_APP_URL'] as const;
  const originals = keys.map((key) => [key, process.env[key]] as const);
  return {
    clear() {
      for (const key of keys) delete process.env[key];
    },
    restore() {
      for (const [key, value] of originals) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}
