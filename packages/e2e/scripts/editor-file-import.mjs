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
  try {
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
      await page.evaluate(({ node, input }) => {
        const { app, renderer } = window.__dinksterTest
        const tab = app.activeTab()
        const store = tab.store
        const backend = app.backendForTab(tab)
        const registry = app.registryForTab(tab)
        const events = []
        const record = (event) => {
          events.push({
            event,
            time: new Date().toISOString(),
            tabPresent: app.tabs.get().includes(tab),
            activeTabSame: app.activeTab() === tab,
            storeSame: tab.store === store,
            backendSame: app.backendForTab(tab) === backend,
            registrySame: app.registryForTab(tab) === registry,
            status: backend.connection.status.get(),
            value: structuredClone(
              store.doc.graphs[store.doc.root].nodes[node]?.values[input],
            ),
            row: structuredClone(
              renderer
                .getScene()
                .nodes.find((item) => item.id === node)
                ?.layout.rows.find(
                  (item) => item.kind === 'widget' && item.inputId === input,
                ),
            ),
          })
        }
        const subscriptions = [
          app.tabs.subscribe(() => record('tabs')),
          backend.registry.subscribe(() => record('registry')),
          backend.connection.status.subscribe(() => record('connection')),
          store.document.subscribe(() => record('document')),
        ]
        record('before-file-selection')
        window.__dinksterImportContext = () => {
          record('finished')
          for (const remove of subscriptions) remove()
          delete window.__dinksterImportContext
          return events
        }
      }, field)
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
    // Capability checks through the native HTTP response spanned nine logged
    // seconds on 5800XT1L; allow over 3x that interval, not a speed assertion.
    await expect
      .poll(
        () =>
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
        { timeout: 30_000 },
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
    page.off('request', request)
    page.off('pageerror', error)
    if (surface === 'field') {
      await page
        .evaluate(() => window.__dinksterImportContext?.())
        .then((events) =>
          writeFile(
            join(artifacts, 'native-field-context.json'),
            JSON.stringify(events ?? [], null, 2),
          ),
        )
        .catch(() => {})
    }
  }
}
