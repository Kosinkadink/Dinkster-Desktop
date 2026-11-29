import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '@playwright/test'

export async function importFromEditor(
  page,
  file,
  documentPath,
  surface,
  artifacts,
) {
  const document = JSON.parse(await readFile(documentPath, 'utf8'))
  const graph = document.graphs[document.root]
  const fields = Object.values(graph.nodes).flatMap((node) =>
    Object.entries(node.values).flatMap(([input, value]) =>
      value?.mediaType?.startsWith('video/') ? [{ node: node.id, input }] : [],
    ),
  )
  assert.equal(fields.length, 1, 'Retain the original single-video workflow')
  const field = fields[0]
  await page.waitForFunction(
    (type) =>
      window.__dinksterTest?.renderer &&
      window.__dinksterTest.app.backends
        .get()[0]
        ?.registry.get()
        ?.schemas.has(type),
    graph.nodes[field.node].type,
    { timeout: 30_000 },
  )
  await page.evaluate(async (document) => {
    await window.__dinksterTest.app.openDocument(document, 'Native caller')
    window.__dinksterTest.app.dock.setOpen('right', false)
  }, document)
  assert.deepEqual(
    await page.evaluate(() => window.__dinksterTest.app.activeTab().store.doc),
    document,
    'The caller must start from the retained workflow without changing its graph',
  )
  const uploads = []
  const errors = []
  const request = (value) => {
    if (
      value.method() === 'POST' &&
      new URL(value.url()).pathname.startsWith('/api/assets')
    )
      uploads.push(new URL(value.url()).pathname)
  }
  const error = (value) => errors.push(value.message)
  page.on('request', request)
  page.on('pageerror', error)
  let debuggerSession
  try {
    if (
      surface === 'field' &&
      process.env.DINKSTER_DEVELOPMENT_IMPORT_TRACE === '1'
    ) {
      debuggerSession = await page.context().newCDPSession(page)
      const scripts = []
      debuggerSession.on('Debugger.scriptParsed', (script) =>
        scripts.push(script),
      )
      await debuggerSession.send('Debugger.enable')
      const script = scripts.find((script) =>
        script.url.split('?')[0].endsWith('/src/asset-field-imports.ts'),
      )
      assert.ok(script, 'The actual field import controller must be loaded')
      const { scriptSource } = await debuggerSession.send(
        'Debugger.getScriptSource',
        { scriptId: script.scriptId },
      )
      await page.evaluate(() => {
        window.__nativeFieldTrace = []
      })
      for (const [statement, observation] of [
        [
          'const editor = { ...opened };',
          `{ phase: 'entered', targetKind: opened.target.kind,
            execution: opened.tab.execution !== undefined,
            allowed: assetQuickListAllowed(opened.spec, opened.declaredType, opened.mergeableTypes) }`,
        ],
        [
          'if (!targetCurrent(editor)) return;',
          `{
          phase: 'start', targetCurrent: targetCurrent(editor),
          tabPresent: app.tabs.get().includes(editor.tab),
          editor: { graphId: editor.graphId, target: editor.target, spec: editor.spec,
            declaredType: editor.declaredType, sourceFilename: editor.sourceFilename },
          row: window.__dinksterTest.renderer.getScene().nodes.find(node => node.id === target.nodeId)
            ?.layout.rows.find(row => row.kind === 'widget' && row.valueKey === target.valueKey)
        }`,
        ],
        [
          'abort.abort();',
          `{
          phase: 'cancel', connectionChanged, committing, aborted: abort.signal.aborted,
          ownsOperation: operations.get(key) === operation,
          tabPresent: app.tabs.get().includes(tab), sameStore: tab.store === store,
          execution: tab.execution !== undefined, sameBackend: app.backendForTab(tab) === backend,
          sameRegistry: app.registryForTab(tab) === registry, sameProject: activeProjectId() === project,
          sameValue: JSON.stringify(storedValue()) === JSON.stringify(before),
          targetCurrent: targetCurrent(editor),
          row: window.__dinksterTest.renderer.getScene().nodes.find(node => node.id === target.nodeId)
            ?.layout.rows.find(row => row.kind === 'widget' && row.valueKey === target.valueKey)
        }`,
        ],
      ]) {
        const offset = scriptSource.indexOf(statement)
        assert.ok(
          offset >= 0,
          `Missing field controller tracepoint: ${statement}`,
        )
        const preceding = scriptSource.slice(0, offset).split('\n')
        await debuggerSession.send('Debugger.setBreakpoint', {
          location: {
            scriptId: script.scriptId,
            lineNumber: preceding.length - 1,
            columnNumber: preceding.at(-1).length,
          },
          condition: `(() => { try { window.__nativeFieldTrace.push(${observation}) }
            catch (error) { window.__nativeFieldTrace.push({ error: String(error) }) }
            return false })()`,
        })
      }
    }
    if (surface === 'field') {
      const point = await page.waitForFunction(
        ({ node: id, input }) => {
          const renderer = window.__dinksterTest.renderer
          const node = renderer.getScene().nodes.find((node) => node.id === id)
          const row = node?.layout.rows.find(
            (row) => row.kind === 'widget' && row.inputId === input,
          )
          if (!row) return undefined
          const viewport = renderer.getViewport()
          const rect = document
            .querySelector('[data-testid=graph-canvas]')
            .getBoundingClientRect()
          return {
            x:
              rect.left +
              (node.x + node.layout.width / 2) * viewport.scale +
              viewport.x,
            y:
              rect.top +
              (node.y + row.y + row.height / 2) * viewport.scale +
              viewport.y,
          }
        },
        field,
        { timeout: 30_000 },
      )
      const position = await point.jsonValue()
      await page.mouse.click(position.x, position.y)
      const editor = page.locator('[data-editor-surface="asset-quick-list"]')
      await expect(editor.locator('.asset-quick-list')).toBeVisible()
      await page.screenshot({
        path: join(artifacts, 'native-field-before.png'),
      })
      await editor.locator('input[type=file]').setInputFiles(file)
      await expect(editor).toHaveCount(0)
    } else {
      await page.locator('#development-native-source').setInputFiles(file)
      await page.locator('#development-native-source').evaluate((input) => {
        const transfer = new DataTransfer()
        transfer.items.add(input.files[0])
        const canvas = document.querySelector('[data-testid=graph-canvas]')
        const bounds = canvas.getBoundingClientRect()
        canvas.dispatchEvent(
          new DragEvent('drop', {
            bubbles: true,
            cancelable: true,
            clientX: bounds.left + bounds.width / 2,
            clientY: bounds.top + bounds.height / 2,
            dataTransfer: transfer,
          }),
        )
      })
      const dialog = page.getByTestId('canvas-import-dialog')
      await expect(dialog).toBeVisible()
      await page.screenshot({
        path: join(artifacts, 'native-canvas-before.png'),
      })
      await dialog
        .getByRole('button', { name: 'Import video', exact: true })
        .click()
    }
    await expect
      .poll(() =>
        page.evaluate(
          ({ surface, field, document }) => {
            const current = window.__dinksterTest.app.activeTab().store.doc
            const nodes = current.graphs[current.root].nodes
            return surface === 'field'
              ? JSON.stringify(nodes[field.node].values[field.input]) !==
                  JSON.stringify(
                    document.graphs[document.root].nodes[field.node].values[
                      field.input
                    ],
                  )
              : Object.keys(nodes).length ===
                  Object.keys(document.graphs[document.root].nodes).length + 1
          },
          { surface, field, document },
        ),
      )
      .toBe(true)
    const after = await page.evaluate(
      () => window.__dinksterTest.app.activeTab().store.doc,
    )
    const changed =
      surface === 'field'
        ? after.graphs[after.root].nodes[field.node]
        : Object.values(after.graphs[after.root].nodes).find(
            (node) => !graph.nodes[node.id],
          )
    const assets = Object.values(changed.values).filter((value) =>
      value?.mediaType?.startsWith('video/'),
    )
    assert.equal(assets.length, 1)
    const asset = assets[0]
    if (surface === 'field') {
      const expected = structuredClone(document)
      expected.graphs[expected.root].nodes[field.node].values[field.input] =
        asset
      assert.deepEqual(after, expected)
    } else {
      for (const [id, node] of Object.entries(graph.nodes))
        assert.deepEqual(after.graphs[after.root].nodes[id], node)
      for (const name of ['links', 'nets', 'reroutes'])
        assert.deepEqual(after.graphs[after.root][name], graph[name])
    }
    assert.deepEqual(
      uploads,
      [],
      'Native callers must not fall back to browser byte uploads',
    )
    assert.deepEqual(errors, [])
    await writeFile(
      join(artifacts, `native-${surface}-document.json`),
      JSON.stringify(after, null, 2),
    )
    await page.screenshot({
      path: join(artifacts, `native-${surface}-after.png`),
    })
    return { asset, uploads, pageErrors: errors }
  } catch (error) {
    await page
      .evaluate(() => ({
        document: window.__dinksterTest.app.activeTab().store.doc,
        visibleText: document.body.innerText,
      }))
      .then((state) =>
        writeFile(
          join(artifacts, `native-${surface}-failure.json`),
          JSON.stringify({ ...state, uploads, pageErrors: errors }, null, 2),
        ),
      )
      .catch(() => {})
    await page
      .screenshot({ path: join(artifacts, `native-${surface}-failure.png`) })
      .catch(() => {})
    throw error
  } finally {
    if (debuggerSession) {
      await page
        .evaluate(() => window.__nativeFieldTrace)
        .then((trace) =>
          writeFile(
            join(artifacts, 'native-field-trace.json'),
            JSON.stringify(trace, null, 2),
          ),
        )
        .catch(() => {})
      await debuggerSession.detach().catch(() => {})
    }
    page.off('request', request)
    page.off('pageerror', error)
  }
}
