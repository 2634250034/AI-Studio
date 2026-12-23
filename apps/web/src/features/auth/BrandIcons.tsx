interface Props { size?: number }

export function WeComIcon({ size = 21 }: Props) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path fill="currentColor" d="M8.2 5.1c-3.1 0-5.6 2.1-5.6 4.8 0 1.5.8 2.8 2.1 3.7l-.6 2.2 2.1-1.1c.6.2 1.3.3 2 .3 3.1 0 5.6-2.1 5.6-4.8S11.3 5.1 8.2 5.1Zm7.1 4.5c.1.3.1.6.1.9 0 1.5-.7 2.8-1.9 3.8.6 2.2 2.7 3.8 5.2 3.8.7 0 1.4-.1 2-.4l1.9 1 .-.5-2c1.1-.9 1.8-2.2 1.8-3.6 0-2.6-2.4-4.7-5.4-4.7-1.2 0-2.3.4-3.2 1.2Z" />
    <circle cx="6.6" cy="9.6" r=".9" fill="var(--paper)" /><circle cx="10" cy="9.6" r=".9" fill="var(--paper)" />
  </svg>
}

export function DingTalkIcon({ size = 21 }: Props) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path fill="currentColor" d="M20.8 8.1c-.4-1.8-2-2.8-4-2.3l-5.4 1.5-1.8-3.1c-.6-1-1.8-1.3-2.7-.7-.8.5-1.1 1.5-.7 2.4l2.2 4.6-3.8 1.1c-1.3.4-1.6 2-.5 2.7l5.5 3.5-1.4 2.4c-.5.9.3 2 1.3 1.5l5.9-3.2-2.4-1.9 3.7-.7c1-.2 1.1-1.5.2-1.9l-2.8-1.2 4.9-1.6c1.4-.5 2.1-1.7 1.8-2.8Z" />
  </svg>
}

export function FeishuIcon({ size = 21 }: Props) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path fill="currentColor" d="M4 4.5h6.1c1.8 0 3.3.7 4.5 2.1l5.4 6.2c.5.6.1 1.5-.7 1.5h-5l2.3 2.6c.5.6.1 1.5-.7 1.5H10c-1.6 0-3.1-.7-4.1-2L2.7 12c-.5-.6-.1-1.5.7-1.5h4.2L3.3 6c-.5-.6-.1-1.5.7-1.5Z" />
    <path fill="var(--paper)" d="M8.1 10.5h5.4l2.1 2.3h-5.4z" opacity=".9" />
  </svg>
}
