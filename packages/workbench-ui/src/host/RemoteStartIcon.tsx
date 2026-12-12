const startIcons = {
  desktop: (
    <>
      <rect x="2.25" y="3.25" width="19.5" height="14" rx="3.2" fill="currentColor" fillOpacity=".12" />
      <path d="M12 6.5v7m-3-3 3 3 3-3M12 17.5v3M8 21h8" />
    </>
  ),
  devices: (
    <>
      <path d="M11 17H5a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3v.5M8 17v3m-3 0h6" />
      <rect x="14" y="9" width="8" height="12" rx="2.2" fill="currentColor" fillOpacity=".12" />
      <path d="M17.5 18.5h1" />
    </>
  ),
  sample: (
    <>
      <path d="M2 10V6.5A2.5 2.5 0 0 1 4.5 4h4c2.2 0 2.2 2.5 4.5 2.5h5A3 3 0 0 1 21 9.5" />
      <rect x="2" y="9" width="20" height="12" rx="3" fill="currentColor" fillOpacity=".16" />
      <path d="M12 11q.6 3.4 4 4-3.4.6-4 4-.6-3.4-4-4 3.4-.6 4-4" fill="currentColor" stroke="none" />
    </>
  ),
  cloud: (
    <>
      <path
        d="M7 19.5a5 5 0 0 1-.55-10A6 6 0 0 1 18.2 11a4.3 4.3 0 0 1-.5 8.5Z"
        fill="currentColor"
        fillOpacity=".13"
      />
      <path d="M6.45 9.5a5 5 0 0 1 3.75 1.1M18.2 11a4.3 4.3 0 0 0-2.6.55" />
    </>
  ),
  guide: <path d="M12 6C9 4 5 4 2 5v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1v14" />,
};

export function RemoteStartIcon({ name, size = 21 }: { name: keyof typeof startIcons; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={size < 20 ? 1.9 : 1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {startIcons[name]}
    </svg>
  );
}
