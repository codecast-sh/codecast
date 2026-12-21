import { Redirect } from 'expo-router';

// The tab bar's New is an action, never a place: its press opens the new
// session sheet over the current tab (the listener in _layout). A deep link
// that lands here goes to the inbox instead of a blank screen.
export default function NewSessionTab() {
  return <Redirect href="/(tabs)/inbox" />;
}
