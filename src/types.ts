export type Target = {
  alias: string
  host: string
  user: string
  port: number
  identity: string
  explicitKey?: boolean
  passwordLogin?: boolean
  runtime?: 'native' | 'managed' | 'custom'
  launcher: string
  codex: string
  root: string
}
export type Host = Pick<Target, 'alias' | 'host' | 'user' | 'port' | 'identity'>
export type Bootstrap = {
  localUser?: string
  verified?: Target
  scanId?: string
  connection?: Connection
  restoreError?: string
  hosts: Host[]
  deviceId: string
  deviceName: string
  last: { native?: boolean; agent?: Agent; account: string; target: Target } | null
}
export type Workspace = {
  project?: { id: string; name: string }
  kind: 'server' | 'device'
  id: string
  path: string
  identity?: string
}
export type Project = {
  remoteServer?: string
  nativeId?: string
  device?: string
  id: string
  name: string
  path: string
  pinned?: boolean
}
export type NativeBinding = {
  id: string
  key: string
  agent: Agent
  after?: string
  lastReply?: string
  lastQuestion?: string
  lastMessage?: string
  replies?: number
  started?: boolean
}
export type Transfer = {
  root: string
  active: string
  revision: number
  sessions: NativeBinding[]
  source?: string
  workspace?: Workspace
}
export type Chat = {
  transfer?: Transfer | { root: string }
  runtimeId?: string
  missingRuntime?: boolean
  pendingSwitch?: boolean
  branch?: { source: string; turn: string | null }
  instance?: string
  structured?: boolean
  nativeProject?: string
  sourceProject?: string
  imported?: boolean
  linkedWorkspace?: boolean
  workspace?: Workspace
  direct?: boolean
  agent: Agent
  id: string
  projectId: string | null
  cwd: string
  name: string
  created: number
  updated: number
  pinned?: boolean
  archived?: boolean
  thread?: string
  customName?: boolean
}
export type Device = {
  plugins?: string[]
  route: string
  id: string
  name: string
  workspace: string
  lastSeen: number
  platform: string
}
export type Account = {
  nativeSync?: boolean
  disabled?: string[]
  instances?: Record<string, string>
  version: number
  account: string
  devices: Device[]
  defaultWorkspace: string
  projects: Project[]
  chats: Chat[]
  choices?: import('./sharedChoices').Choices
  prompt_at?: number
  instructions: string
}
export type Publication = {
  native?: boolean
  kind: Agent
  path: string
  environment: string
  managed: boolean
}
export type ServerRegistration = {
  account: string
  host: string
  port: number
  user: string
  alias: string
  directory: string
  programs: Record<string, Agent>
}
export type Connection = {
  hostSystem?: import('./serverInfo').HostSystem
  registration?: ServerRegistration
  quotaSnapshot?: Record<string, import('./agentInfo').Quota>
  unavailable?: string[]
  detectedAgents?: Candidate[]
  publicAgents?: Publication[]
  instance?: string
  viaDevice?: string | null
  station?: { device: string; program: string }
  draftOrigin?: [string, string]
  direct?: boolean
  loginWarning?: string
  agent: Agent
  target: Target
  profile: Account
  device: Device
  codexVersion: string
  catalog?: import('./catalog').Catalog
  workspace: string
  personalWorkspace: string
  signedOut?: boolean
  runtimeLauncher?: string
  runtimeHome: string
  hostHome: string
}
export type LoginParams = { target: Target }
export type Agent = import('./agents').AgentKind
export type Scan = {
  native?: boolean
  kind: Agent
  path?: string
  preferred?: string
  launcher: string
  root: string
}
export type Candidate = {
  accountLabel?: string
  published?: Publication
  native?: boolean
  signedOut?: boolean
  environment?: string
  kind: Agent
  name: string
  version: string
  path: string
  problem: string
}
export type Probe = {
  publicAgents?: Publication[]
  runtimeError?: string
  runtime?: Target['runtime']
  root: string
  runtimeHome: string
  agents: Candidate[]
}
