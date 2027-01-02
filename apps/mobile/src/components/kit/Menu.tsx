import { View } from "react-native";
import { useThemeColors } from "../../lib/theme";
import { Icon, type IconName } from "./Icon";
import { Row } from "./Row";
import { Sheet } from "./Sheet";

export interface MenuItem {
  key: string;
  label: string;
  subtitle?: string;
  icon?: IconName;
  selected?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  onPress: () => void;
}

export interface MenuProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  items: readonly MenuItem[];
}

/**
 * Single action / selection menu across Helm mobile (overflow buttons, filters, long-press).
 */
export function Menu({ open, onClose, title, items }: MenuProps) {
  const c = useThemeColors();
  return (
    <Sheet open={open} onClose={onClose} title={title} scrollable={false}>
      <View>
        {items.map((item) => (
          <Row
            key={item.key}
            title={item.label}
            subtitle={item.subtitle}
            destructive={item.destructive}
            disabled={item.disabled}
            selected={item.selected}
            leading={
              item.icon ? (
                <Icon
                  name={item.icon}
                  size={19}
                  color={item.destructive ? c.danger : item.selected ? c.accent : c.muted}
                />
              ) : undefined
            }
            trailing={item.selected ? <Icon name="check" size={18} color={c.accent} /> : undefined}
            onPress={() => {
              onClose();
              item.onPress();
            }}
          />
        ))}
      </View>
    </Sheet>
  );
}
