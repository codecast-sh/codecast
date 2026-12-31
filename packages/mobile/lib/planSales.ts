// Whether this phone shows what a plan costs and any way to buy, change or
// ask for one. Never on iOS: Apple allows digital plans to be sold there only
// through its own in-app purchase (App Review guideline 3.1.1), and the app
// has none. It holds whether or not payments are open on the server, so
// switching them on changes nothing on an iPhone.
import { Platform } from 'react-native';

export const showsPlanSales = (): boolean => Platform.OS !== 'ios';
