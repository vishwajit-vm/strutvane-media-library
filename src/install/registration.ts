/**
 * The registration step framework 0.5 apps need for every table listed in `config/media.ts`
 * (media-library#15). Kept free of imports, so the installer entry doesn't load the framework.
 *
 * @module
 */

/**
 * The one step that gives a listed table its model class on framework 0.5, named exactly: the file,
 * the method, the import. Shared by the boot error and the installer output.
 *
 * @example
 * registrationStep('Order')
 * // "On framework 0.5, add media().register(Order) to the boot() of app/providers/app.provider.ts …"
 */
export function registrationStep(model: string): string {
  return `On framework 0.5, add media().register(${model}) to the boot() of app/providers/app.provider.ts, with import { media } from '@strutvane/media-library' and an import of ${model} from your model file; on framework 0.6 and later the model catalog loads it, so this is not needed.`
}
