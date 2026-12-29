import {Provider} from 'jotai/react';
import type {Store} from 'jotai/vanilla';
import {createContext, useContext, type ReactNode} from 'react';
import type {Settings} from './backends.ts';
import type {CapacityFeed} from './brigade/capacity-feed.ts';
import type {LaunchBrigade} from './brigade/launch.ts';
import type {ConfigRepository} from './config-repository.ts';
import type {ErrorLog} from './logger.ts';
import type {PopupLayer} from './popup/layer.ts';
import type {Providers} from './providers/index.ts';
import type {Checkout} from './space-target.ts';
import type {IssueReads} from './tracker.ts';

/** What the TUI's components are handed rather than look up. */
export type TuiServices = {
	/** The process's jotai store, which holds the config snapshot. */
	store: Store;
	config: ConfigRepository;
	/** What a launch, and the choice of an agent for one, asks of brigade. */
	brigade: LaunchBrigade;
	/** What brigade's accounts have left, for the rail and the capacity view. */
	capacity: CapacityFeed;
	/** The checkout the TUI runs in, read once at start-up. */
	checkout: Checkout;
	/** Read once at start-up, after the repo's .envrc. */
	settings: Pick<Settings, 'state'>;
	/** Built once at start-up from the config's tracker and VCS host settings. */
	providers: Providers;
	issues: IssueReads;
	/** What the rail's error count and list show. */
	errors: ErrorLog;
	popups: PopupLayer;
};

const ServicesContext = createContext<TuiServices | null>(null);

export function TuiServicesProvider({
	services,
	children,
}: {
	services: TuiServices;
	children?: ReactNode;
}): ReactNode {
	return (
		<Provider store={services.store}>
			<ServicesContext.Provider value={services}>
				{children}
			</ServicesContext.Provider>
		</Provider>
	);
}

export function useTuiServices(): TuiServices {
	const services = useContext(ServicesContext);
	if (!services) throw new Error('No TuiServicesProvider above this component');
	return services;
}
