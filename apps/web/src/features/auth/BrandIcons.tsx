interface Props { size?: number }

export function WeComIcon({ size = 21 }: Props) {
  return <img src="/brands/wecom.svg" width={size} height={size} alt="" aria-hidden="true" draggable={false} />
}

export function DingTalkIcon({ size = 21 }: Props) {
  return <img src="/brands/dingtalk.svg" width={size} height={size} alt="" aria-hidden="true" draggable={false} />
}

export function FeishuIcon({ size = 21 }: Props) {
  return <img src="/brands/feishu.svg" width={size} height={size} alt="" aria-hidden="true" draggable={false} />
}
