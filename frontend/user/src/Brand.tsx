export function BrandMark() {
  return <span className="workspace-mark" aria-hidden="true">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3a6 6 0 0 1 6 6v1.5a4.5 4.5 0 0 1-4.5 4.5H10l-4 3.5V9a6 6 0 0 1 6-6Z" />
      <circle cx="10.5" cy="9.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.5" cy="9.5" r="1" fill="currentColor" stroke="none" />
    </svg>
  </span>;
}

export function Brand() {
  return <div className="brand" translate="no">
    <BrandMark />
    <strong>Personal Agent</strong>
  </div>;
}
