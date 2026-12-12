import { useForkRebase } from "../useForkRebase";
import { AboutVersionTitle } from "./AboutVersionTitle";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ForkUpdateRow({ about = false }: { about?: boolean }) {
  const setting = useSearchableSetting();
  const { denial, description, control } = useForkRebase();
  return (
    <SettingsRow
      id={setting(about ? "app-version" : "rebase-fork").id}
      title={<AboutVersionTitle />}
      managed={denial}
      description={description}
      control={control}
    />
  );
}
