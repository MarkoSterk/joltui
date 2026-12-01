import Router, {
    type RouteParameters,
} from "./router.js";
import { isElementCancellation } from "./cancellation.js";
import { InvalidServerComponentResponseError } from "./errorResponse.js";
import ErrorHandler, {
    type ErrorHandlerClass,
} from "./errorHandler.js";
import {
    CustomElement,
    type FetchHtmlRequest,
} from "./customElement.js";
import { transformSelector } from "./selectorParser/index.js";
import {
    Lifecycle,
    getLifecycleMethods,
} from "./lifecycle.js";

let prototypeMethodsModified = false;

function normalizeJoltAttributeName(
    name: string,
): string {
    if (!name.startsWith(":")) {
        return name;
    }

    const shorthandName = name.substring(1);

    if (
        !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(
            shorthandName,
        )
    ) {
        throw new DOMException(
            `Invalid JoltUI attribute name '${name}'.`,
            "InvalidCharacterError",
        );
    }

    return `data-jolt-${shorthandName}`;
}

function getAttributeBindingName(
    normalizedName: string,
): string {
    const attributeName = normalizedName.startsWith(
        "data-jolt-",
    )
        ? normalizedName.substring(
            "data-jolt-".length,
        )
        : normalizedName;

    return `attr.${attributeName}`;
}

function findManagingCustomElement<
    TApp extends App<TApp>,
>(
    element: Element,
): CustomElement<TApp> | null {
    let current: Element | null = element;

    while (current) {
        if (current instanceof CustomElement) {
            return current as CustomElement<TApp>;
        }

        if (current.localName.includes("-")) {
            return null;
        }

        current = current.parentElement;
    }

    return null;
}

export const dataEventEnum = {
    CHANGE: "app-data-change",
    QUERY_CHANGE: "query-parameter-change",
} as const;

export type AppDataChangeDetail = {
    field: string;
};

export type AppDataChangeEvent =
    CustomEvent<AppDataChangeDetail>;

export type AppQueryChangeDetail = {
    field: string;
};

export type AppQueryChangeEvent =
    CustomEvent<AppQueryChangeDetail>;

interface AppEventMap
    extends GlobalEventHandlersEventMap {
    "app-data-change": AppDataChangeEvent;
    "query-parameter-change": AppQueryChangeEvent;
}

type AppEventListener<
    K extends keyof AppEventMap,
> = (
    this: Element,
    event: AppEventMap[K],
) => void;

type DataChangeListener =
    AppEventListener<
        typeof dataEventEnum.CHANGE
    >;

export type DataStructure =
    Record<string, unknown>;

export type AppContainer<
    TApp extends App<TApp> = App<any>,
> = Element & {
    app: TApp;
};

export type AppConfig<
    TApp extends App<TApp> = App<any>,
> = {
    appName: string;
    serverComponentsUrl?: string | null;
    dataStructure?: DataStructure | null;
    container?: AppContainer<TApp> | null;
    templatesCacheDuration?: number | null;
    templatesCacheCleanupInterval?: number | null;
};

type ElementHtmlSetter = (
    this: Element,
    value: string,
) => void;

type TemplatesCacheEntry = {
    template: string;
    duration: number;
    setTime: number;
};

function assertCacheDuration(
    value: number,
    propertyName: string,
): void {
    if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 0
    ) {
        throw new TypeError(
            `${propertyName} must be a finite, non-negative number.`,
        );
    }
}

function stableSerialize(
    value: unknown,
    seen: WeakSet<object> = new WeakSet(),
): string {
    if (value === null) {
        return "null";
    }

    if (typeof value === "number" && !Number.isFinite(value)) {
        return JSON.stringify({
            type: "number",
            value: String(value),
        });
    }

    if (typeof value === "bigint") {
        return JSON.stringify({
            type: "bigint",
            value: value.toString(),
        });
    }

    if (typeof value !== "object") {
        return JSON.stringify(
            value === undefined
                ? { type: "undefined" }
                : value,
        ) ?? String(value);
    }

    if (value instanceof Date) {
        return JSON.stringify({
            type: "date",
            value: value.toISOString(),
        });
    }

    if (seen.has(value)) {
        throw new TypeError(
            "Template cache key values cannot contain circular references.",
        );
    }

    seen.add(value);

    const serialized = Array.isArray(value)
        ? `[${value.map(item => stableSerialize(item, seen)).join(",")}]`
        : `{${Object.entries(value)
            .sort(([first], [second]) =>
                first.localeCompare(second),
            )
            .map(([key, item]) =>
                `${JSON.stringify(key)}:${stableSerialize(item, seen)}`,
            )
            .join(",")}}`;

    seen.delete(value);
    return serialized;
}

class App<
    TApp extends App<TApp> = any,
> {
    readonly errorHandlers:
        readonly ErrorHandlerClass<TApp>[] = [];

    protected _errorHandlerInstances:
        readonly ErrorHandler<TApp>[] = [];

    protected readonly _identifier = "app";
    protected readonly _appName: string;
    protected _serverComponentsUrl: string | null = null;

    protected _container:
        AppContainer<TApp> | null;

    protected _dataStructure:
        Map<string, unknown>;

    protected _router:
        Router<TApp> | null = null;

    protected readonly _dataChangeListeners:
        Map<string, DataChangeListener> =
            new Map();

    protected readonly _handledErrors:
        WeakMap<Error, Promise<void>> =
            new WeakMap();

    protected readonly _originalInnerHTML:
        ElementHtmlSetter;

    protected readonly _originalOuterHTML:
        ElementHtmlSetter;

    protected readonly _originalInsertAdjacentHTML:
        typeof Element.prototype.insertAdjacentHTML;

    protected readonly _originalSetAttribute:
        typeof Element.prototype.setAttribute;

    protected readonly _originalGetAttribute:
        typeof Element.prototype.getAttribute;

    protected readonly _originalRemoveAttribute:
        typeof Element.prototype.removeAttribute;

    protected readonly _originalHasAttribute:
        typeof Element.prototype.hasAttribute;

    protected readonly _originalToggleAttribute:
        typeof Element.prototype.toggleAttribute;

    protected readonly _originalDocQS:
        typeof Document.prototype.querySelector;

    protected readonly _originalDocQSA:
        typeof Document.prototype.querySelectorAll;

    protected readonly _originalElQS:
        typeof Element.prototype.querySelector;

    protected readonly _originalElQSA:
        typeof Element.prototype.querySelectorAll;

    protected readonly _templatesCache:
        Map<string, TemplatesCacheEntry>;

    protected readonly _pendingTemplateCache:
        Map<string, Promise<string>> = new Map();

    protected _templatesCacheGeneration = 0;

    protected _templatesCacheDefaultDuration: number = 300;

    protected _templatesCacheCleanupInterval: number = 60;

    protected _templatesCacheCleanupTimer:
        ReturnType<typeof globalThis.setInterval> | null = null;

    constructor({
        appName,
        serverComponentsUrl = null,
        dataStructure = null,
        container = null,
        templatesCacheDuration = null,
        templatesCacheCleanupInterval = null,
    }: AppConfig<TApp>) {
        if (
            typeof appName !== "string" ||
            appName.trim().length === 0
        ) {
            throw new TypeError(
                "Application name must be a non-empty string.",
            );
        }

        this._appName = appName;
        if (templatesCacheDuration !== null) {
            assertCacheDuration(
                templatesCacheDuration,
                "templatesCacheDuration",
            );
            this._templatesCacheDefaultDuration = templatesCacheDuration;
        }

        if (templatesCacheCleanupInterval !== null) {
            assertCacheDuration(
                templatesCacheCleanupInterval,
                "templatesCacheCleanupInterval",
            );
            this._templatesCacheCleanupInterval =
                templatesCacheCleanupInterval;
        }

        if (serverComponentsUrl !== null) {
            this.serverComponentsUrl =
                serverComponentsUrl;
        }

        this._container =
            container as AppContainer<TApp> | null;

        this._dataStructure = new Map(
            Object.entries(dataStructure ?? {}),
        );

        this._originalInnerHTML =
            this.getRequiredSetter(
                Element.prototype,
                "innerHTML",
            );

        this._originalOuterHTML =
            this.getRequiredSetter(
                Element.prototype,
                "outerHTML",
            );

        this._originalInsertAdjacentHTML =
            Element.prototype
                .insertAdjacentHTML;

        this._originalSetAttribute =
            Element.prototype.setAttribute;

        this._originalGetAttribute =
            Element.prototype.getAttribute;

        this._originalRemoveAttribute =
            Element.prototype
                .removeAttribute;

        this._originalHasAttribute =
            Element.prototype.hasAttribute;

        this._originalToggleAttribute =
            Element.prototype.toggleAttribute;

        this._originalDocQS =
            Document.prototype.querySelector;

        this._originalDocQSA =
            Document.prototype.querySelectorAll;

        this._originalElQS =
            Element.prototype.querySelector;

        this._originalElQSA =
            Element.prototype.querySelectorAll;

        this._templatesCache = new Map<string, TemplatesCacheEntry>;
    }

    init = async (
        target?: string | Element,
    ): Promise<void> => {
        const container =
            this._resolveContainer(target);

        this._container = container;
        this._container.app = this.application;
        this._container.setAttribute(
            "app-id",
            this.generateHash(),
        );

        this._startTemplatesCacheCleanup();

        this._modifyPrototypeMethods();

        this._errorHandlerInstances = this._initializeErrorHandlers();

        await this._runLifecycleStage(
            Lifecycle.BEFORE_INIT,
        );

        await this._runLifecycleStage(
            Lifecycle.EXTENSION_INIT,
        );

        this._router =
            this.routerGenerator();

        if (this._router) {
            await this._router.route();
        }

        await this._waitForSubelements();

        await this._runLifecycleStage(
            Lifecycle.AFTER_INIT,
        );
    };

    protected get application(): TApp {
        return this as unknown as TApp;
    }

    protected routerGenerator():
        Router<TApp> | null {
        return null;
    }

    protected _resolveContainer(
        target?: string | Element,
    ): AppContainer<TApp> {
        const configuredTarget =
            target ?? this._container;

        if (!configuredTarget) {
            throw new Error(
                "Missing application container at startup.",
            );
        }

        const container =
            typeof configuredTarget === "string"
                ? document.querySelector(
                    configuredTarget,
                )
                : configuredTarget;

        if (!container) {
            throw new Error(
                "Could not find the application container.",
            );
        }

        return container as AppContainer<TApp>;
    }

    registerDataListener = (
        component: CustomElement<TApp>,
    ): void => {
        const dataField =
            component.dataField;

        if (!dataField) {
            return;
        }

        if (
            !this._dataStructure.has(
                dataField,
            )
        ) {
            throw new Error(
                `Data field '${dataField}' does not exist.`,
            );
        }

        const listener:
            DataChangeListener =
            event => {
                if (
                    event.detail.field !==
                        dataField ||
                    component.abortSignal.aborted
                ) {
                    return;
                }

                void component
                    .rerender()
                    .catch(error => {
                        if (
                            isElementCancellation(
                                error,
                            )
                        ) {
                            return;
                        }

                        void this
                            .handleErrorOnce(error)
                            .catch(handlerError => {
                                globalThis.reportError(
                                    handlerError,
                                );
                            });
                    });
            };

        const key =
            this._generateListenerKey(
                dataField,
                component,
            );

        const existingListener =
            this._dataChangeListeners.get(
                key,
            );

        if (existingListener) {
            this.removeEventListener(
                dataEventEnum.CHANGE,
                existingListener,
            );
        }

        this._dataChangeListeners.set(
            key,
            listener,
        );

        this.addEventListener(
            dataEventEnum.CHANGE,
            listener,
        );
    };

    removeDataListener = (
        component: CustomElement<TApp>,
    ): void => {
        const dataField =
            component.dataField;

        if (!dataField) {
            return;
        }

        const key =
            this._generateListenerKey(
                dataField,
                component,
            );

        const listener =
            this._dataChangeListeners.get(
                key,
            );

        if (!listener) {
            return;
        }

        this.removeEventListener(
            dataEventEnum.CHANGE,
            listener,
        );

        this._dataChangeListeners.delete(
            key,
        );
    };

    generateHash = (
        length = 16,
    ): string => {
        if (
            !Number.isInteger(length) ||
            length <= 0
        ) {
            throw new RangeError(
                "Hash length must be a positive integer.",
            );
        }

        const bytes =
            new Uint8Array(length);

        crypto.getRandomValues(bytes);

        return Array.from(
            bytes,
            byte =>
                byte
                    .toString(16)
                    .padStart(2, "0"),
        ).join("");
    };

    protected _generateListenerKey(
        field: string,
        component: CustomElement<TApp>,
    ): string {
        return (
            `${field}-` +
            `${component.tagName}-` +
            `${component.hashId}`
        );
    }

    protected async _waitForSubelements():
        Promise<void> {
        const customElements =
            Array.from(
                this.querySelectorAll("*"),
            ).filter(
                (
                    element,
                ): element is CustomElement<TApp> =>
                    element instanceof
                    CustomElement,
            ).filter(element => {
                // Each top-level component waits for its own children.
                let parent: Element | null = element.parentElement;
                while (parent && parent !== this.container) {
                    if (parent instanceof CustomElement) return false;
                    parent = parent.parentElement;
                }
                return parent === this.container;
            });

        await Promise.all(
            customElements.map(
                element =>
                    element.initComplete,
            ),
        );
    }

    protected _initializeErrorHandlers(): ErrorHandler<TApp>[] {
        const handlerInstances = [];
        for(const ErrorHandlerClass of this.errorHandlers){
            if (
                typeof ErrorHandlerClass !==
                    "function" ||
                !(
                    ErrorHandlerClass.prototype
                    instanceof ErrorHandler
                )
            ) {
                throw new TypeError(
                    "Application error handlers must extend ErrorHandler.",
                );
            }

            handlerInstances.push(new ErrorHandlerClass(
                this.application,
            ));
        }
        return handlerInstances;
    }

    protected async _runLifecycleStage(
        stage: Lifecycle,
    ): Promise<void> {
        for (
            const { method }
            of getLifecycleMethods(
                this,
                stage,
            )
        ) {
            await method.call(this);
        }
    }

    querySelector<
        TElement extends Element = Element,
    >(
        selector: string,
    ): TElement | null {
        return this.container
            .querySelector<TElement>(
                selector,
            );
    }

    querySelectorAll<
        TElement extends Element = Element,
    >(
        selector: string,
    ): NodeListOf<TElement> {
        return this.container
            .querySelectorAll<TElement>(
                selector,
            );
    }

    getElementById(
        id: string,
    ): Element | null {
        return this.querySelector(
            `#${CSS.escape(id)}`,
        );
    }

    getElementsByClassName(
        className: string,
    ): HTMLCollectionOf<Element> {
        return this.container
            .getElementsByClassName(
                className,
            );
    }

    getElementsByTagName<
        K extends keyof HTMLElementTagNameMap,
    >(
        tagName: K,
    ): HTMLCollectionOf<
        HTMLElementTagNameMap[K]
    > {
        return this.container
            .getElementsByTagName(
                tagName,
            );
    }

    matches(
        selector: string,
    ): boolean {
        return this.container
            .matches(selector);
    }

    /** Returning handles the response but cancels its render/prefetch. */
    onInvalidServerComponentResponse(
        error: InvalidServerComponentResponseError,
    ): void | Promise<void> {
        throw error;
    }

    handleError = async (
        error: unknown,
    ): Promise<void> => {
        if (isElementCancellation(error)) return;
        if (!(error instanceof Error)) {
            throw new Error("Failed to handle error. Provided instance is not an instance of Error.");
        }
        for (
            const errorHandler
            of this._errorHandlerInstances
        ) {
            if (
                await errorHandler.handle(
                    error,
                )
            ) {
                return;
            }
        }

        throw error;
    };

    handleErrorOnce = (
        error: unknown,
    ): Promise<void> => {
        if (!(error instanceof Error)) {
            return Promise.reject(
                new Error(
                    "Failed to handle error. Provided " +
                    "instance is not an instance of Error.",
                ),
            );
        }

        const existing =
            this._handledErrors.get(error);

        if (existing) {
            return existing;
        }

        const handling = this.handleError(error);
        this._handledErrors.set(error, handling);
        return handling;
    };

    addEventListener<
        K extends keyof AppEventMap,
    >(
        eventType: K,
        listener: AppEventListener<K>,
        options?:
            boolean |
            AddEventListenerOptions,
    ): void;

    addEventListener(
        eventType: string,
        listener:
            EventListenerOrEventListenerObject,
        options?:
            boolean |
            AddEventListenerOptions,
    ): void;

    addEventListener(
        eventType: string,
        listener:
            EventListenerOrEventListenerObject,
        options?:
            boolean |
            AddEventListenerOptions,
    ): void {
        this.container.addEventListener(
            eventType,
            listener,
            options,
        );
    }

    removeEventListener<
        K extends keyof AppEventMap,
    >(
        eventType: K,
        listener: AppEventListener<K>,
        options?:
            boolean |
            EventListenerOptions,
    ): void;

    removeEventListener(
        eventType: string,
        listener:
            EventListenerOrEventListenerObject,
        options?:
            boolean |
            EventListenerOptions,
    ): void;

    removeEventListener(
        eventType: string,
        listener:
            EventListenerOrEventListenerObject,
        options?:
            boolean |
            EventListenerOptions,
    ): void {
        this.container.removeEventListener(
            eventType,
            listener,
            options,
        );
    }

    insertAdjacentHTML(
        position: InsertPosition,
        markup: string,
    ): void {
        this.container
            .insertAdjacentHTML(
                position,
                markup,
            );
    }

    protected _modifyPrototypeMethods = () => {
        if (prototypeMethodsModified) {
            return;
        }

        const appInstance = this;

        const innerHTMLDescriptor =
            Object.getOwnPropertyDescriptor(
                Element.prototype,
                "innerHTML",
            );
        const outerHTMLDescriptor =
            Object.getOwnPropertyDescriptor(
                Element.prototype,
                "outerHTML",
            );

        if (
            !innerHTMLDescriptor ||
            typeof innerHTMLDescriptor.set !== "function"
        ) {
            throw new Error(
                "Missing native Element.innerHTML setter.",
            );
        }

        if (
            !outerHTMLDescriptor ||
            typeof outerHTMLDescriptor.set !== "function"
        ) {
            throw new Error(
                "Missing native Element.outerHTML setter.",
            );
        }

        const nativeInnerHTMLSetter =
            appInstance._originalInnerHTML as (
                this: Element,
                value: unknown,
            ) => void;
        const nativeOuterHTMLSetter =
            appInstance._originalOuterHTML as (
                this: Element,
                value: unknown,
            ) => void;
        const nativeInsertAdjacentHTML =
            appInstance._originalInsertAdjacentHTML as (
                this: Element,
                position: InsertPosition,
                value: unknown,
            ) => void;

        Element.prototype.setAttribute = function(
            name: string,
            value: string,
        ): void {
            if (typeof name !== "string") {
                appInstance._originalSetAttribute.call(
                    this,
                    name,
                    value,
                );
                return;
            }

            const normalizedName =
                normalizeJoltAttributeName(name);
            const previousValue =
                appInstance._originalGetAttribute.call(
                    this,
                    normalizedName,
                );

            appInstance._originalSetAttribute.call(
                this,
                normalizedName,
                value,
            );

            const currentValue =
                appInstance._originalGetAttribute.call(
                    this,
                    normalizedName,
                );

            if (
                this instanceof CustomElement &&
                previousValue !== currentValue
            ) {
                void this._refreshBoundElements(
                    getAttributeBindingName(
                        normalizedName,
                    ),
                );
            }
        };

        Element.prototype.removeAttribute = function(
            name: string,
        ): void {
            if (typeof name !== "string") {
                appInstance._originalRemoveAttribute.call(
                    this,
                    name,
                );
                return;
            }

            const normalizedName =
                normalizeJoltAttributeName(name);
            const attributeExisted =
                appInstance._originalHasAttribute.call(
                    this,
                    normalizedName,
                );

            appInstance._originalRemoveAttribute.call(
                this,
                normalizedName,
            );

            if (
                this instanceof CustomElement &&
                attributeExisted
            ) {
                void this._refreshBoundElements(
                    getAttributeBindingName(
                        normalizedName,
                    ),
                );
            }
        };

        Element.prototype.getAttribute = function(
            name: string,
        ): string | null {
            if (typeof name !== "string") {
                return appInstance._originalGetAttribute.call(
                    this,
                    name,
                );
            }

            return appInstance._originalGetAttribute.call(
                this,
                normalizeJoltAttributeName(name),
            );
        };

        Element.prototype.hasAttribute = function(
            name: string,
        ): boolean {
            if (typeof name !== "string") {
                return appInstance._originalHasAttribute.call(
                    this,
                    name,
                );
            }

            return appInstance._originalHasAttribute.call(
                this,
                normalizeJoltAttributeName(name),
            );
        };

        Element.prototype.toggleAttribute = function(
            name: string,
            force?: boolean,
        ): boolean {
            if (typeof name !== "string") {
                return appInstance._originalToggleAttribute.call(
                    this,
                    name,
                    force,
                );
            }

            const normalizedName =
                normalizeJoltAttributeName(name);
            const existedBefore =
                appInstance._originalHasAttribute.call(
                    this,
                    normalizedName,
                );
            const existsAfter =
                appInstance._originalToggleAttribute.call(
                this,
                normalizedName,
                force,
            );

            if (
                this instanceof CustomElement &&
                existedBefore !== existsAfter
            ) {
                void this._refreshBoundElements(
                    getAttributeBindingName(
                        normalizedName,
                    ),
                );
            }

            return existsAfter;
        };

        const elementsBetween = (
            first: Node | null,
            end: Node | null,
        ): Element[] => {
            const elements: Element[] = [];
            let current = first;

            while (current && current !== end) {
                if (current instanceof Element) {
                    elements.push(current);
                }
                current = current.nextSibling;
            }

            return elements;
        };

        Element.prototype.insertAdjacentHTML = function(
            position: InsertPosition,
            html: string,
        ): void {
            const customElement =
                findManagingCustomElement<TApp>(this);

            if (
                !customElement ||
                typeof html !== "string"
            ) {
                nativeInsertAdjacentHTML.call(
                    this,
                    position,
                    html,
                );
                return;
            }

            const renderedTemplate =
                customElement.dotJSengine(html);

            if (!renderedTemplate) {
                return;
            }

            const parent = this.parentNode;
            const previousSibling = this.previousSibling;
            const nextSibling = this.nextSibling;
            const firstChild = this.firstChild;
            const lastChild = this.lastChild;

            nativeInsertAdjacentHTML.call(
                this,
                position,
                renderedTemplate,
            );

            let insertedElements: Element[];
            switch (position) {
                case "beforebegin":
                    insertedElements = parent
                        ? elementsBetween(
                              previousSibling
                                  ? previousSibling.nextSibling
                                  : parent.firstChild,
                              this,
                          )
                        : [];
                    break;
                case "afterbegin":
                    insertedElements = elementsBetween(
                        this.firstChild,
                        firstChild,
                    );
                    break;
                case "beforeend":
                    insertedElements = elementsBetween(
                        lastChild
                            ? lastChild.nextSibling
                            : this.firstChild,
                        null,
                    );
                    break;
                case "afterend":
                    insertedElements = parent
                        ? elementsBetween(
                              this.nextSibling,
                              nextSibling,
                          )
                        : [];
                    break;
            }

            customElement.tagInsertedElements(
                insertedElements,
            );
            customElement.hydrate(insertedElements);
        };

        Object.defineProperty(
            Element.prototype,
            "innerHTML",
            {
                ...innerHTMLDescriptor,
                set: function(
                    this: Element,
                    html: unknown,
                ): void {
                    const customElement =
                        findManagingCustomElement<TApp>(
                            this,
                        );

                    if (
                        !customElement ||
                        typeof html !== "string"
                    ) {
                        nativeInnerHTMLSetter.call(
                            this,
                            html,
                        );
                        return;
                    }

                    nativeInnerHTMLSetter.call(this, "");
                    this.insertAdjacentHTML(
                        "afterbegin",
                        html.trim(),
                    );
                },
            },
        );

        Object.defineProperty(
            Element.prototype,
            "outerHTML",
            {
                ...outerHTMLDescriptor,
                set: function(
                    this: Element,
                    html: unknown,
                ): void {
                    const customElement =
                        findManagingCustomElement<TApp>(
                            this,
                        );

                    if (
                        !customElement ||
                        typeof html !== "string"
                    ) {
                        nativeOuterHTMLSetter.call(
                            this,
                            html,
                        );
                        return;
                    }

                    const renderedTemplate =
                        customElement.dotJSengine(
                            html.trim(),
                        );

                    if (!renderedTemplate) {
                        return;
                    }

                    const parent = this.parentNode;
                    const previousSibling =
                        this.previousSibling;
                    const nextSibling =
                        this.nextSibling;

                    nativeOuterHTMLSetter.call(
                        this,
                        renderedTemplate,
                    );

                    const insertedElements = parent
                        ? elementsBetween(
                              previousSibling
                                  ? previousSibling.nextSibling
                                  : parent.firstChild,
                              nextSibling,
                          )
                        : [];

                    customElement.tagInsertedElements(
                        insertedElements,
                    );
                    customElement.hydrate(
                        insertedElements,
                    );
                },
            },
        );

        Document.prototype.querySelector = function(selector: string) {
            if (typeof selector !== "string") {
                return appInstance._originalDocQS.call(
                    this,
                    selector,
                );
            }

            const newSelector = transformSelector(selector)
            return appInstance._originalDocQS.call(this, newSelector);
        };

        Document.prototype.querySelectorAll = function(selector: string) {
            if (typeof selector !== "string") {
                return appInstance._originalDocQSA.call(
                    this,
                    selector,
                );
            }

            const newSelector = transformSelector(selector)
            return appInstance._originalDocQSA.call(this, newSelector);
        };

        Element.prototype.querySelector = function(selector: string) {
            if (typeof selector !== "string") {
                return appInstance._originalElQS.call(
                    this,
                    selector,
                );
            }

            const newSelector = transformSelector(selector)
            return appInstance._originalElQS.call(this, newSelector);
        };

        Element.prototype.querySelectorAll = function(selector: string) {
            if (typeof selector !== "string") {
                return appInstance._originalElQSA.call(
                    this,
                    selector,
                );
            }

            const newSelector = transformSelector(selector)
            return appInstance._originalElQSA.call(this, newSelector);
        };

        prototypeMethodsModified = true;

    }


    getRequiredSetter(
        prototype: object,
        propertyName: string,
    ): ElementHtmlSetter {
        const descriptor =
            Object.getOwnPropertyDescriptor(
                prototype,
                propertyName,
            );

        if (
            typeof descriptor?.set !==
            "function"
        ) {
            throw new Error(
                `Missing setter for ` +
                `"${propertyName}".`,
            );
        }

        return descriptor.set as ElementHtmlSetter;
    }

    getData<T = unknown>(
        field: string,
    ): T {
        if (!this._dataStructure.has(field)
        ) {
            throw new Error(
                `Data field '${field}' does not exist.`,
            );
        }
        return this._dataStructure.get(field) as T;
    }

    setData(
        field: string,
        data: unknown,
    ): void {
        if (!this._dataStructure.has(field)
        ) {
            throw new Error(
                `Data field '${field}' does not exist.`,
            );
        }
        this._dataStructure.set(
            field,
            data,
        );
        this._dataChangeEvent(field);
    }

    protected _dataChangeEvent(
        field: string,
    ): void {
        this.container.dispatchEvent(
            new CustomEvent<
                AppDataChangeDetail
            >(
                dataEventEnum.CHANGE,
                {
                    detail: { field },
                },
            ),
        );
    }

    protected _queryChangeEvent(
        field: string,
    ): void {
        this.container.dispatchEvent(
            new CustomEvent<
                AppQueryChangeDetail
            >(
                dataEventEnum.QUERY_CHANGE,
                {
                    detail: { field },
                },
            ),
        );
    }

    protected _getChangedQueryParameterNames(
        previousParameters: URLSearchParams,
        currentParameters: URLSearchParams,
    ): string[] {
        const parameterNames = new Set([
            ...previousParameters.keys(),
            ...currentParameters.keys(),
        ]);
        const changedParameterNames: string[] = [];

        for (const parameterName of parameterNames) {
            const previousValues =
                previousParameters.getAll(
                    parameterName,
                );
            const currentValues =
                currentParameters.getAll(
                    parameterName,
                );

            if (
                previousValues.length !==
                    currentValues.length ||
                previousValues.some(
                    (value, index) =>
                        value !==
                        currentValues[index],
                )
            ) {
                changedParameterNames.push(
                    parameterName,
                );
            }
        }

        return changedParameterNames;
    }

    protected _emitQueryParameterChanges(
        parameterNames: readonly string[],
    ): void {
        for (const parameterName of parameterNames) {
            this._queryChangeEvent(parameterName);
        }
    }

    get data():
        ReadonlyMap<string, unknown> {
        return this._dataStructure;
    }

    get children(): HTMLCollection {
        return this.container.children;
    }

    get childNodes(): NodeListOf<ChildNode> {
        return this.container.childNodes;
    }

    get container():
        AppContainer<TApp> {
        if (!this._container) {
            throw new Error(
                "Application container is not initialized.",
            );
        }

        return this._container;
    }

    get router(): Router<TApp> {
        if (!this._router) {
            throw new Error(
                "Router is not initialized.",
            );
        }

        return this._router;
    }

    get currentRouteParameters(): RouteParameters {
        return this._router?.routeParameters ?? {};
    }

    get appName(): string {
        return this._appName;
    }

    get serverComponentsUrl(): string | null {
        return this._serverComponentsUrl;
    }

    set serverComponentsUrl(value: string) {
        if (typeof value !== "string") {
            throw new TypeError(
                "Server components URL must be a string.",
            );
        }

        this._serverComponentsUrl = value;
    }

    get identifier(): string {
        return this._identifier;
    }

    get originalInnerHTML():
        ElementHtmlSetter {
        return this._originalInnerHTML;
    }

    get originalInsertAdjacentHTML():
        typeof Element.prototype.insertAdjacentHTML {
        return this
            ._originalInsertAdjacentHTML;
    }

    get queryParameters():
        Record<string, string> {
        return Object.fromEntries(
            new URLSearchParams(
                location.search,
            ),
        );
    }

    set queryParameters(
        params: Record<string, string>,
    ) {
        const url =
            new URL(location.href);
        const previousParameters =
            new URLSearchParams(url.search);

        url.search = "";

        for (
            const [key, value]
            of Object.entries(params)
        ) {
            url.searchParams.set(
                key,
                value,
            );
        }

        const changedParameterNames =
            this._getChangedQueryParameterNames(
                previousParameters,
                url.searchParams,
            );

        if (changedParameterNames.length === 0) {
            return;
        }

        history.pushState(
            history.state,
            "",
            url,
        );

        this._emitQueryParameterChanges(
            changedParameterNames,
        );
    }

    setQueryParameters(params: Record<
            string, string
        >,): void{
        this.queryParameters = params;
    }

    updateQueryParameters(
        params: Record<
            string,
            string | number | null
        >,
    ): void {
        const url =
            new URL(location.href);
        const previousParameters =
            new URLSearchParams(url.search);

        for (
            const [key, value]
            of Object.entries(params)
        ) {
            if (value === null) {
                url.searchParams.delete(key);
                continue;
            }

            url.searchParams.set(
                key,
                String(value),
            );
        }

        const changedParameterNames =
            this._getChangedQueryParameterNames(
                previousParameters,
                url.searchParams,
            );

        if (changedParameterNames.length === 0) {
            return;
        }

        history.pushState(
            history.state,
            "",
            url,
        );

        this._emitQueryParameterChanges(
            changedParameterNames,
        );
    }

    createQueryParametersString(
        params: Record<
            string,
            string | number
        >,
        exclude?: string[]
    ): string {
        const searchParams =
            new URLSearchParams();

        for (
            const [key, value]
            of Object.entries(params)
        ) {
            if(exclude && exclude.includes(key)){
                continue;
            }
            searchParams.set(
                key,
                String(value),
            );
        }

        return searchParams.toString();
    }

    getTemplateCacheKey(
        tagName: string,
        args: Record<string, unknown> = {},
    ): string {
        const queryParameters = Array.from(
            new URLSearchParams(location.search).entries(),
        ).sort(
            ([firstKey, firstValue], [secondKey, secondValue]) =>
                firstKey.localeCompare(secondKey) ||
                firstValue.localeCompare(secondValue),
        );
        const routeParameters =
            this._router?.routeParameters ?? {};

        return stableSerialize({
            tagName: tagName.toLowerCase(),
            routeParameters,
            queryParameters,
            args,
        });
    }

    getServerComponentCacheKey(
        request: FetchHtmlRequest,
    ): string {
        return stableSerialize({
            type: "server-component",
            tagName: request.tagName.trim().toLowerCase(),
            groupName: request.groupName?.trim() || "default",
            routeParameters: request.routeParameters ?? {},
            queryParameters: request.queryParameters ?? {},
            attributes: request.attributes ?? {},
        });
    }

    setCachedTemplate(
        key: string,
        template: string,
        duration: number,
    ): void {
        assertCacheDuration(duration, "duration");

        if (duration === 0) {
            this._templatesCache.delete(key);
            return;
        }

        this._templatesCache.set(key, {
            template,
            duration,
            setTime: Date.now(),
        });
    }

    getCachedTemplate(key: string): string | null {
        const cache = this._templatesCache.get(key);

        if (!cache) {
            return null;
        }

        if (
            Date.now() - cache.setTime >=
            cache.duration * 1000
        ) {
            this._templatesCache.delete(key);
            return null;
        }

        return cache.template;
    }

    async getOrSetCachedTemplate(
        key: string,
        duration: number,
        templateFactory: () => string | Promise<string>,
    ): Promise<string> {
        const cachedTemplate =
            this.getCachedTemplate(key);

        if (cachedTemplate !== null) {
            return cachedTemplate;
        }

        const pendingTemplate =
            this._pendingTemplateCache.get(key);

        if (pendingTemplate) {
            return await pendingTemplate;
        }

        const generation = this._templatesCacheGeneration;
        const templatePromise = Promise.resolve()
            .then(templateFactory)
            .then(template => {
                if (generation === this._templatesCacheGeneration) {
                    this.setCachedTemplate(
                        key,
                        template,
                        duration,
                    );
                }
                return template;
            })
            .finally(() => {
                if (this._pendingTemplateCache.get(key) === templatePromise) {
                    this._pendingTemplateCache.delete(key);
                }
            });

        this._pendingTemplateCache.set(
            key,
            templatePromise,
        );

        return await templatePromise;
    }

    removeCachedTemplate(key: string): boolean {
        return this._templatesCache.delete(key);
    }

    clearTemplatesCache(): void {
        this._templatesCacheGeneration++;
        this._templatesCache.clear();
        this._pendingTemplateCache.clear();
    }

    cleanTemplatesCache = (): number => {
        const currentTime = Date.now();
        let removedEntries = 0;

        for (const [key, cache] of this._templatesCache) {
            if (
                currentTime - cache.setTime >=
                cache.duration * 1000
            ) {
                this._templatesCache.delete(key);
                removedEntries++;
            }
        }

        return removedEntries;
    };

    protected _startTemplatesCacheCleanup(): void {
        if (this._templatesCacheCleanupTimer !== null) {
            globalThis.clearInterval(
                this._templatesCacheCleanupTimer,
            );
            this._templatesCacheCleanupTimer = null;
        }

        if (this._templatesCacheCleanupInterval === 0) {
            return;
        }

        this._templatesCacheCleanupTimer =
            globalThis.setInterval(
                this.cleanTemplatesCache,
                this._templatesCacheCleanupInterval * 1000,
            );
    }

    get hash(): string {
        return location.hash;
    }

    get port(): string {
        return location.port;
    }

    get hostname(): string {
        return location.hostname;
    }

    get host(): string {
        return location.host;
    }

    get pathname(): string {
        return location.pathname;
    }

    get origin(): string {
        return location.origin;
    }

    get templatesCacheDuration(): number {
        return this._templatesCacheDefaultDuration;
    }

    set templatesCacheDuration(duration: number) {
        assertCacheDuration(
            duration,
            "templatesCacheDuration",
        );
        this._templatesCacheDefaultDuration = duration;
    }

    get templatesCacheCleanupInterval(): number {
        return this._templatesCacheCleanupInterval;
    }

    set templatesCacheCleanupInterval(
        interval: number,
    ) {
        assertCacheDuration(
            interval,
            "templatesCacheCleanupInterval",
        );
        this._templatesCacheCleanupInterval = interval;
        this._startTemplatesCacheCleanup();
    }
}

export default App;
