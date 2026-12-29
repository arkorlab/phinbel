import { createAdapter, type UpwindPlugin } from '@stayingupwind/adapter';
import phinbel from 'phinbel/upwind';

const plugin: UpwindPlugin = phinbel();
export default createAdapter({ plugins: [plugin] });

// @ts-expect-error The factory now returns a plugin object.
phinbel()(createAdapter());
