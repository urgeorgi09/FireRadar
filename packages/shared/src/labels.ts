/**
 * Централен речник за превод на кодове към потребителски текст.
 * Използва се в AlertsPage, OperationsPage и popup-ите на картата,
 * за да не се показват сурови английски кодове (pending, confirmed...).
 */

// Статуси на граждански сигнали и сигнали от кули
export const ALERT_STATUS_LABEL: Record<string, string> = {
  pending:      'Чакащ',
  confirmed:    'Потвърден',
  dismissed:    'Отхвърлен',
  false_alarm:  'Фалшива тревога',
  extinguished: 'Угасен',
}

// Статуси на дрон
export const DRONE_STATUS_LABEL: Record<string, string> = {
  idle:         'В база',
  en_route:     'В движение',
  inspecting:   'Разузнава',
  firefighting: 'Гаси',
  returning:    'Връща се',
}

// Статуси на мисии с дрон
export const DRONE_MISSION_STATUS_LABEL: Record<string, string> = {
  queued:           'На опашка',
  dispatched:       'Изпратена',
  en_route:         'В движение',
  on_station:       'На позиция',
  returning:        'Връща се',
  completed:        'Завършена',
  aborted_override: 'Прекъсната от диспечер',
  failed:           'Неуспешна',
}

// Статуси на доброволчески мисии
export const VOLUNTEER_MISSION_STATUS_LABEL: Record<string, string> = {
  assigned:  'Възложена',
  en_route:  'На път',
  on_scene:  'На място',
  completed: 'Завършена',
  aborted:   'Прекратена',
}

// Действия от журнала (audit log) — за AdminPage
export const AUDIT_ACTION_LABEL: Record<string, string> = {
  change_role:          'Промяна на роля',
  activate_user:        'Активиране на потребител',
  deactivate_user:      'Деактивиране на потребител',
  tower_alert_created:  'Сигнал от кула',
  tower_alert_confirmed:'Потвърден сигнал от кула',
  tower_alert_false_alarm: 'Фалшива тревога (кула)',
  tower_alert_extinguished: 'Угасен пожар (кула)',
  dispatch_drone:       'Изпращане на дрон',
  drone_status_changed: 'Промяна на статус на дрон',
  alert_confirmed:      'Потвърден граждански сигнал',
  alert_dismissed:      'Отхвърлен граждански сигнал',
  alert_extinguished:   'Угасен граждански пожар',
  auto_dispatch_recon:  'Автоматично изпращане на разузнавач',
  sensor_key_created:   'Създаден сензорен ключ',
  sensor_tower_alert:   'Сигнал от сензор',
}

// Роли
export const ROLE_LABEL: Record<string, string> = {
  admin:      'Администратор',
  dispatcher: 'Диспечер',
  observer:   'Наблюдател / Хижар',
  pilot:      'БЛА оператор',
  volunteer:  'Доброволец',
  citizen:    'Гражданин',
}

/** Връща превода или оригиналния код ако няма превод. */
export function label(map: Record<string, string>, key: string): string {
  return map[key] ?? key
}
