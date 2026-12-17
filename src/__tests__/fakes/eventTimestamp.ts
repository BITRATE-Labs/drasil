export const toTimestamp = (value: string | Date | null | undefined): number => {
  if (!value) {
    return 0;
  }
  return new Date(value).getTime();
};
