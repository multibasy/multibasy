import os from 'node:os'

import { must } from './shell'

/**
 * The container of one of the master stack's services. Compose names containers differently under
 * each installer, so it is found by the labels of the compose project the panel itself belongs to.
 */
export async function masterContainer(service: string, self = os.hostname()): Promise<string> {
  const project = (
    await must('finding this installation', 'docker', ['inspect', '-f', '{{index .Config.Labels "com.docker.compose.project"}}', self])
  ).trim()
  if (!project) throw new Error('The panel is not running under compose, so its database containers cannot be found')
  const names = (
    await must('finding the master database', 'docker', [
      'ps', '-a', '--format', '{{.Names}}',
      '--filter', `label=com.docker.compose.project=${project}`,
      '--filter', `label=com.docker.compose.service=${service}`,
    ])
  ).split('\n').map((name) => name.trim()).filter(Boolean)
  if (names.length !== 1) throw new Error(`Expected one master ${service} container, found ${names.length}`)
  return names[0]
}
