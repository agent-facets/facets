#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1'
import { MessageProcessor } from '@a2ui/web_core/processing'
import { EventType } from '@ag-ui/core'
import { RunFinishedEventSchema, RunStartedEventSchema, StateSnapshotEventSchema } from '@ag-ui/core/schemas'
import { EventEncoder } from '@ag-ui/encoder'
import { AxiError, runAxiCli } from 'axi-sdk-js'

const [command, value] = process.argv.slice(2)
const markerPattern = /^[a-z0-9-]{1,80}$/
const surfaceId = 'protocol-probe'

function validatedMarker(marker) {
  if (typeof marker !== 'string' || !markerPattern.test(marker)) {
    throw new AxiError('Supply one lowercase marker up to 80 characters.', 'VALIDATION_ERROR', ['Use show <marker>'])
  }
  return marker
}

function emitAgUi(marker) {
  const threadId = surfaceId
  const runId = marker
  const events = [
    RunStartedEventSchema.parse({ type: EventType.RUN_STARTED, threadId, runId }),
    StateSnapshotEventSchema.parse({ type: EventType.STATE_SNAPSHOT, snapshot: { marker } }),
    RunFinishedEventSchema.parse({ type: EventType.RUN_FINISHED, threadId, runId }),
  ]
  const encoder = new EventEncoder()
  for (const event of events) process.stdout.write(encoder.encode(event))
}

function emitA2Ui(marker) {
  const messages = [
    { version: '1.0', createSurface: { surfaceId, catalogId: basicCatalog.id } },
    { version: '1.0', updateComponents: { surfaceId, components: [{ id: 'root', component: 'Text', text: marker }] } },
  ]
  for (const message of messages) console.log(JSON.stringify(message))
}

async function receiveA2Ui() {
  const messages = readFileSync(0, 'utf8').trim().split('\n').map(JSON.parse)
  const processor = new MessageProcessor([basicCatalog], undefined, { version: '1.0' })
  try {
    await processor.processMessages(messages)
    const component = processor.model.getSurface(surfaceId)?.componentsModel.get('root')
    assert.equal(component?.type, 'Text')
    console.log(JSON.stringify({ surfaceId, marker: validatedMarker(component.properties.text) }))
  } finally {
    processor.dispose()
  }
}

if (command === 'ag-ui') {
  emitAgUi(validatedMarker(value))
} else if (command === 'a2ui') {
  emitA2Ui(validatedMarker(value))
} else if (command === 'a2ui-receive') {
  await receiveA2Ui()
} else {
  const hint = 'Run show <marker> to check the installed fixture.'
  await runAxiCli({
    description: 'Read-only Facet protocol fixture',
    version: '1.0.0',
    topLevelHelp: hint,
    home: () => ({ next: hint }),
    commands: {
      show(args) {
        if (args.length !== 1) throw new AxiError('Expected one marker.', 'VALIDATION_ERROR', [hint])
        return { count: 1, marker: validatedMarker(args[0]) }
      },
      update() {
        throw new AxiError('Update this fixture through Facets.', 'VALIDATION_ERROR')
      },
    },
  })
}
