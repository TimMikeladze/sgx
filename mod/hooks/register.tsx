// Entry: list the features; the framework wires them into Claude Code.
import type { Register } from 'claude-code'

import { mount } from '../src/framework/index.tsx'
import { companion } from '../src/features/companion.ts'
import { diagram } from '../src/features/diagram.ts'
import { explain } from '../src/features/explain.ts'
import { mapcommand } from '../src/features/mapcommand.ts'
import { tour } from '../src/features/tour.ts'

export const register: Register = on => {
  mount(on, [companion, explain, diagram, mapcommand, tour])
}
