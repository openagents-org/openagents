/** The product's own delete glyph, in the colour of the text around it. */
export function DeleteIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 1024 1024" fill="currentColor" aria-hidden className={className}>
      <path d="M832 1024H192V288h64v672h512V288h64v736zM128 160h768v64H128z" />
      <path d="M672 224H352V0h320z m-256-64h192V64h-192zM384 384h64v448h-64zM576 384h64v448h-64z" />
    </svg>
  );
}
