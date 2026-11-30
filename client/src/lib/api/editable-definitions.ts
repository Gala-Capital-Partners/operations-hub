import { call } from '@/lib/api/task-instances'

export type DefinitionInput = {
  brandId: string
  locationId: string | null
  name: string
  description: string
  category: 'Opening' | 'Midday' | 'Closing'
  recurrenceRule: string | null
  startDate: string
  endDate: string | null
  scheduleMode: 'all_day' | 'timed'
  scheduledTimes: string[]
  dueTime: string | null
  numericUnit: string | null
  numericMin: number | null
  numericMax: number | null
  revision: number
}

export type EditableDefinition = DefinitionInput & { id: string }

export const editableDefinitions = {
  list(brandId: string, locationId: string) {
    return call<{ definitions: EditableDefinition[] }>(
      `/task-definitions?${new URLSearchParams({ brandId, locationId })}`,
    )
  },
  save(id: string, input: DefinitionInput) {
    return call<EditableDefinition>(`/task-definitions/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(input),
    })
  },
}
