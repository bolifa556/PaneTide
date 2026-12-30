import type { ReactNode } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { DropdownMenu as Menu } from 'radix-ui'

export function SettingChoice({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string
  value: string
  options: Record<string, string>
  disabled?: boolean
  onChange: (key: string) => void
}) {
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className="setting-choice" aria-label={label} disabled={disabled}>
        <span>{options[value] ?? value}</span>
        <ChevronDown size={14} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          className="menu setting-options"
          aria-label={label + '选项'}
          align="end"
          sideOffset={12}
          collisionPadding={10}
        >
          <Menu.RadioGroup value={value} onValueChange={onChange}>
            {Object.entries(options).map(([id, text]) => (
              <Menu.RadioItem key={id} value={id}>
                {text}
                <Menu.ItemIndicator forceMount>
                  <Check size={14} />
                </Menu.ItemIndicator>
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}

export function SettingLine({
  name,
  children,
  tip,
}: {
  name: ReactNode
  children: ReactNode
  tip?: ReactNode
}) {
  return (
    <div className="setting-line">
      <div>
        {name}
        {tip && <small>{tip}</small>}
      </div>
      <div className="val">{children}</div>
    </div>
  )
}
