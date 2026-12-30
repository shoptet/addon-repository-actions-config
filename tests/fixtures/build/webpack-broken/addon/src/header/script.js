// Deliberately broken: the imported module does not exist, so webpack must fail.
import { decorate } from './does-not-exist.js';

decorate(document.querySelector('.header-top'));
