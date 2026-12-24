import { t } from '../Locale/translate'
import { personalDataRetentionDays } from './retention'

const sectionKeys = {
  terms: ['demo', 'accounts', 'payments', 'submissions', 'changes'],
  privacy: ['data', 'location', 'use', 'sharing', 'retention', 'choices', 'changes'],
} as const

export function localizedPolicySections(policy: keyof typeof sectionKeys) {
  const days = personalDataRetentionDays()
  return sectionKeys[policy].map((section) => {
    const body = t(`legal.${policy}.${section}.body`)
    return {
      title: t(`legal.${policy}.${section}.title`),
      // The notice promises a period only while the nightly job keeps to one.
      body: section === 'retention' && days ? `${body} ${t('legal.privacy.retention.cleared', { days })}` : body,
    }
  })
}
