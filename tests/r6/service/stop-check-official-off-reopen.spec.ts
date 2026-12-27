import { it } from 'vitest'
import { officialOff } from './stop-check-official-off-case.ts'

it('官方正在答的时候关掉官方，但写盘被锁：不重试，直接重开，之后官方一笔不多', () => officialOff('不重试，直接重开'))
