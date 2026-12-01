/** The EchoForge mark: a double helix whose rungs are audio level bars. */
export function LogoMark({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true" focusable="false">
      <rect width="64" height="64" rx="16" fill="#0F1E22" />
      <path
        d="M6 32C11.5 50.67 13.5 50.67 19 32C24.5 13.33 26.5 13.33 32 32C37.5 50.67 39.5 50.67 45 32C50.5 13.33 52.5 13.33 58 32"
        stroke="#4FA8E8"
        strokeWidth="3"
        strokeLinecap="round"
        opacity="0.75"
      />
      <path
        className="logo-rungs"
        d="M9.25 26.06V37.94M12.5 19.4V44.6M15.75 27.05V36.95M22.25 24.08V39.92M25.5 25.7V38.3M28.75 22.6V41.4M35.25 25.07V38.93M38.5 18V46M41.75 26.55V37.45M48.25 23.58V40.42M51.5 25V39M54.75 24.57V39.43"
        stroke="#9FF0DF"
        strokeWidth="2.2"
        strokeLinecap="round"
        opacity="0.6"
      />
      <path
        d="M6 32C11.5 13.33 13.5 13.33 19 32C24.5 50.67 26.5 50.67 32 32C37.5 13.33 39.5 13.33 45 32C50.5 50.67 52.5 50.67 58 32"
        stroke="#2BD4B4"
        strokeWidth="3.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="wordmark">
      Echo<span className="wordmark-accent">Forge</span>
    </span>
  );
}
