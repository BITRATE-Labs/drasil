const paths = {
  inbox: 'M3 14 6 5h12l3 9v5H3z M3 14h5l1.5 3h5l1.5-3h5',
  history: 'M3 11a9 9 0 1 1 2.5 7 M3 5v6h6 M12 7v5l3 2',
  rules: 'M5 3h11l3 3v15H5z M9 9h6 M9 13h2 M9 17h2 M14 15l1.5 1.5L19 12',
  setup:
    'M3 6h3m4 0h11 M3 12h10m4 0h4 M3 18h4m4 0h10 M6 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M13 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M7 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  operations: 'M2 12h5l3-8 4 16 3-8h5',
  switch: 'm8 9 4-4 4 4m-8 6 4 4 4-4',
  back: 'M20 12H4m7-7-7 7 7 7',
  forward: 'M4 12h16m-7-7 7 7-7 7',
  refresh: 'M20 5v6h-6 M20 11a8 8 0 1 0-1 6',
  search: 'M18 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 5 6',
  filter: 'M3 6h18M6 12h12M9 18h6',
  open: 'M14 4h6v6m0-6-9 9m0-8H4v15h15v-7',
  logout: 'M10 4H4v16h6m0-8h11m-5-5 5 5-5 5',
  check: 'm5 12 4 4L19 6',
  chevron: 'm9 6 6 6-6 6',
};

export function WorkspaceIcon({
  name,
  size = 18,
}: {
  readonly name: keyof typeof paths;
  readonly size?: number;
}) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
