import { defineFeature, toolName } from '../framework/index.tsx'

export const tour = defineFeature({
  id: 'tour',
  commands: [
    {
      name: 'tour',
      description: 'Guided tour: Claude explores the code and fills the mind map, a diagram and an explanation',
      argumentHint: '[area or question]',
      run: async (kit, args) => {
        const area = args.trim() || 'this codebase'
        kit.submit(
            [
            `Give me a guided tour of ${area}. Explore the relevant code first, then:`,
            `1. Record the main areas and how they relate with mcp__sgx__mindmap (action "add"), giving each node a one-line note and its files.`,
            `2. Draw the architecture or main flow with ${toolName('diagram')}.`,
            `3. Put a concise walkthrough (where to start reading, key files, gotchas) in ${toolName('explain')}.`,
            'Finish in chat with at most 5 lines.',
          ].join('\n'),
        )
        return `Tour of ${area} started.`
      },
    },
  ],
})
