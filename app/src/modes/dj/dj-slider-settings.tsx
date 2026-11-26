import { StyleSheet, View } from 'react-native';
import { useSettings } from '../../config/settings';
import { SettingToggle } from '../../ui/setting-toggle';

export function DjSliderSettings() {
  const { settings, update } = useSettings();
  return (
    <View style={styles.group}>
      <SettingToggle label="Feedback tátil dos sliders" value={settings.djSliderHaptics}
        onChange={value => update({ djSliderHaptics: value })} />
      <SettingToggle label="Encaixar sliders em degraus" value={settings.djSliderSnap}
        onChange={value => update({ djSliderSnap: value })} />
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: 4 },
});
