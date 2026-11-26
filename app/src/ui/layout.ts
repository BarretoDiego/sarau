import { useWindowDimensions } from 'react-native';

export type FormFactor = 'phone-portrait' | 'phone-landscape' | 'tablet-portrait' | 'tablet-landscape';

/** Um layout por classe de tamanho, não por aparelho (dj.md §6): o lado menor ≥ 600 pt é "tablet". */
export function formFactorFor(width: number, height: number): FormFactor {
  const tablet = Math.min(width, height) >= 600;
  const landscape = width > height;
  return tablet ? (landscape ? 'tablet-landscape' : 'tablet-portrait') : landscape ? 'phone-landscape' : 'phone-portrait';
}

export function useFormFactor() {
  const { width, height } = useWindowDimensions();
  return { formFactor: formFactorFor(width, height), width, height };
}
