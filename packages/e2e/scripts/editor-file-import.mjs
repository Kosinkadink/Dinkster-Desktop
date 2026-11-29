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
  const captions = surface === 'captions' || surface === 'canvas-caption'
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
  let awaitingCanvas = false
  try {
    if (surface === 'field' || surface === 'captions') {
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
      if (surface === 'captions') {
        await expect(editor).toContainText('Any size')
        await expect(editor).not.toContainText(/up to/i)
      }
      await page.screenshot({
        path: join(artifacts, 'native-field-before.png'),
      })
      if (surface === 'captions') {
        await editor
          .getByRole('button', { name: 'Browse folders', exact: true })
          .click()
        const picker = page.getByTestId('asset-editor')
        await expect(picker).toBeVisible()
        await expect(
          picker.getByText('Loading video sources', { exact: true }),
        ).toHaveCount(0)
        await expect(picker).not.toContainText(/up to/i)
        await page.screenshot({
          path: join(artifacts, 'native-picker-caption.png'),
        })
        await page.keyboard.press('Escape')
        await expect(picker).toHaveCount(0)
      } else {
        await editor.locator('input[type=file]').setInputFiles(file)
        await expect(editor).toHaveCount(0)
      }
    }
    if (surface !== 'field') {
      if (captions)
        await page.evaluate(() => {
          const input = document.createElement('input')
          input.type = 'file'
          input.id = 'development-native-source'
          input.hidden = true
          document.body.append(input)
          const timing = { visibleAt: null }
          const observer = new MutationObserver(() => {
            const dialog = document.querySelector(
              '[data-testid=canvas-import-dialog]',
            )
            if (!dialog) return
            const bounds = dialog.getBoundingClientRect()
            if (
              bounds.width &&
              bounds.height &&
              getComputedStyle(dialog).visibility !== 'hidden'
            ) {
              timing.visibleAt = Date.now()
              observer.disconnect()
            }
          })
          window.developmentCaptionDialog = { timing, observer }
          observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
          })
        })
      await page.locator('#development-native-source').setInputFiles(file)
      const droppedAt = await page
        .locator('#development-native-source')
        .evaluate((input) => {
          const transfer = new DataTransfer()
          transfer.items.add(input.files[0])
          const canvas = document.querySelector('[data-testid=graph-canvas]')
          const bounds = canvas.getBoundingClientRect()
          const started = Date.now()
          canvas.dispatchEvent(
            new DragEvent('drop', {
              bubbles: true,
              cancelable: true,
              clientX: bounds.left + bounds.width / 2,
              clientY: bounds.top + bounds.height / 2,
              dataTransfer: transfer,
            }),
          )
          return started
        })
      if (captions)
        await writeFile(
          join(artifacts, 'native-caption-drop.json'),
          JSON.stringify({ droppedAt }),
        )
      const dialog = page.getByTestId('canvas-import-dialog')
      awaitingCanvas = true
      await expect(dialog).toBeVisible()
      awaitingCanvas = false
      await page.screenshot({
        path: join(artifacts, 'native-canvas-before.png'),
      })
      if (captions) {
        await expect(dialog).not.toContainText(/up to/i)
        await dialog
          .getByRole('button', { name: 'Cancel import', exact: true })
          .filter({ hasText: /^Cancel import$/ })
          .click()
        await expect(dialog).toHaveCount(0)
        const after = await page.evaluate(
          () => window.__dinksterTest.app.activeTab().store.doc,
        )
        assert.deepEqual(
          after,
          document,
          'Caption inspection must not edit the workflow',
        )
        assert.deepEqual(
          uploads,
          [],
          'Caption inspection must not upload a file',
        )
        assert.deepEqual(errors, [])
        await writeFile(
          join(artifacts, 'native-caption-document.json'),
          JSON.stringify(after, null, 2),
        )
        return { uploads, pageErrors: errors, unchanged: true }
      }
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
    if (captions && awaitingCanvas) {
      const started = Date.now()
      const lateDialog = await page
        .getByTestId('canvas-import-dialog')
        .waitFor({ state: 'visible', timeout: 15_000 })
        .then(
          () => true,
          () => false,
        )
      await writeFile(
        join(artifacts, 'native-caption-late-dialog.json'),
        JSON.stringify(
          { lateDialog, observedMs: Date.now() - started },
          null,
          2,
        ),
      )
      if (lateDialog)
        await page.screenshot({
          path: join(artifacts, 'native-caption-late-canvas.png'),
        })
    }
    throw error
  } finally {
    if (captions) {
      const timing = await page
        .evaluate(() => {
          const observation = window.developmentCaptionDialog
          observation?.observer.disconnect()
          delete window.developmentCaptionDialog
          return observation?.timing ?? null
        })
        .catch(() => null)
      await writeFile(
        join(artifacts, 'native-caption-dialog-timing.json'),
        JSON.stringify(timing),
      )
    }
    page.off('request', request)
    page.off('pageerror', error)
  }
}
