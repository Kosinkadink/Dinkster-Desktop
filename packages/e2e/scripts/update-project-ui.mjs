import { expect } from '@playwright/test'
import { join } from 'node:path'

// Drive the shipped UI. Health and restart replies belong to the application.
export async function openProject({ page, root, version }) {
  const shell = page.getByTestId('app-shell')
  await expect(shell).toBeVisible({ timeout: 120_000 })
  if ((await shell.getAttribute('data-view')) !== 'editor') {
    const open = page.getByTestId('projects-open')
    if (!(await open.isVisible())) {
      await page
        .getByRole('button', { name: 'Dinkster menu', exact: true })
        .click()
      await page
        .getByRole('menuitem', { name: 'New project', exact: true })
        .click()
      await page
        .getByLabel('Name', { exact: true })
        .fill('Desktop update health')
      await page.getByRole('button', { name: 'Create', exact: true }).click()
    }
    await expect(open).toBeEnabled({ timeout: 120_000 })
    await open.click()
  }
  await expect(shell).toHaveAttribute('data-view', 'editor', {
    timeout: 120_000,
  })
  await expect(page.getByTestId('app-shell-editor')).not.toBeEmpty()
  await page.screenshot({ path: join(root, `project-${version}.png`) })
}

export async function restart({ page, root, version }) {
  await page.keyboard.press('Control+,')
  const restart = page.getByRole('button', {
    name: 'Restart to update',
    exact: true,
  })
  await expect(restart).toBeEnabled({ timeout: 30_000 })
  await page.screenshot({ path: join(root, `restart-${version}.png`) })
  const closed = page
    .waitForEvent('close', { timeout: 120_000 })
    .then(() => 'closed')
  await restart.click()
  const save = page.getByRole('button', { name: 'Save all', exact: true })
  const next = await Promise.race([
    closed,
    save.waitFor({ state: 'visible', timeout: 120_000 }).then(() => 'save'),
  ])
  if (next === 'save') await save.click()
}
