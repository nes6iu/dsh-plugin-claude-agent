import type { CSSProperties, JSX } from 'react'

export interface ClaudeIconProps {
  readonly size?: number
  readonly style?: CSSProperties
  readonly colored?: boolean
}

/**
 * Official Claude Spark / Anthropic Starburst vector mark.
 * Used exclusively to identify Claude Code Agent / Runtime mode and status —
 * never as a standalone plugin configuration entry button.
 */
export function ClaudeIcon({ size = 14, style, colored = true }: ClaudeIconProps): JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill={colored ? '#D97757' : 'currentColor'}
      aria-label="Claude Code"
      style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0, ...style }}
    >
      <path d="M12 1.6c.42 0 .78.3.85.72l.97 6.13 4.02-4.68a.86.86 0 0 1 1.32 1.1l-3.7 4.94 6.14-.9c.42-.06.82.22.9.64.08.41-.19.82-.6.91l-6.06 1.34 5.29 3.22c.37.22.49.7.27 1.07a.85.85 0 0 1-1.15.32l-5.49-2.87 2.28 5.77c.16.4-.04.85-.43 1.01a.85.85 0 0 1-1.08-.44l-2.67-5.6-1.92 5.9a.85.85 0 0 1-1.06.54.85.85 0 0 1-.57-1.05l1.52-6.02-5.13 3.47a.85.85 0 0 1-1.18-.22.85.85 0 0 1 .18-1.18l4.9-3.78-6.18-.47a.85.85 0 0 1-.79-.91c.03-.43.4-.76.83-.74l6.2.1-4.5-4.22a.85.85 0 0 1-.05-1.2.85.85 0 0 1 1.2-.07l4.75 3.94-.94-6.14A.85.85 0 0 1 12 1.6Z" />
    </svg>
  )
}
