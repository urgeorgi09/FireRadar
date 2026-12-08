export interface AlertSubmission {
  lat: number
  lon: number
  description?: string
  captchaToken: string
}

export type FwiClass = 'very-low' | 'low' | 'moderate' | 'high' | 'extreme'
