export type AppLanguage = 'zh' | 'en'

export interface AppOutletContext {
  language: AppLanguage
  setLanguage: (next: AppLanguage) => void
  toggleLanguage: () => void
}
