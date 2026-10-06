// Entry: list the features; the framework wires them into Claude Code.
import type { Register } from 'claude-code'

import { mount } from '../src/framework/index.tsx'
import { live } from '../src/features/live.ts'
import { diagram } from '../src/features/diagram.ts'
import { explain } from '../src/features/explain.ts'
import { mapcommand } from '../src/features/mapcommand.ts'
import { tour } from '../src/features/tour.ts'

export const register: Register = on => {
  mount(on, [live, explain, diagram, mapcommand, tour])
}
