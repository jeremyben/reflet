import * as express from 'express'
import { wrapAsync, wrapAsyncError, unwrap, forwardRejection, nextOnRejection } from './async-wrapper'
import { ClassType, Registration } from './interfaces'
import { isPromise, isClass, isExpressApp, isExpressRouter, isExpress4 } from './type-guards'

// Extractors
import { DYNAMIC_PATH, extractRouterMeta, extractChildrenDeps, RouterMeta } from './router-decorator'
import { extractRoutes } from './route-decorators'
import { extractMiddlewares } from './middleware-decorator'
import { extractErrorHandlers } from './error-handler-decorator'
import { extractParamsMappers, extractParamsMiddlewares } from './param-decorators'
import { createSendContext, extractSendHandler } from './send-decorator'
import { ApplicationMeta, extractApplicationClass } from './application-class'
import { RefletExpressError } from './reflet-error'

/**
 * Main method to register routers into an express application.
 * @param app - express application.
 * @param routers - decorated classes or instances.
 *
 * @example
 * ```ts
 * class Foo {
 *   ＠Get('/some')
 *   get() {}
 * }
 * const app = express()
 * register(app, [Foo])
 * app.listen(3000)
 *
 * // ------
 * // or with instantiation:
 * register(app, [new Foo()])
 * ```
 * ------
 * @public
 */
export function register(app: express.Application, routers: Registration[]): express.Application {
	if (!isExpressApp(app)) {
		throw new RefletExpressError('INVALID_EXPRESS_APP', 'This is not an Express application.')
	}

	const appMeta = extractApplicationClass(app)

	registerRootHandlers(app, appMeta)

	// Retrieve all global middlewares from plain `use` and from application class decorators if any.
	const globalMwares = getGlobalMiddlewares(app)

	for (const router of routers) {
		registerRouter(router, app, globalMwares, [], appMeta?.class)
	}

	registerRootErrorHandlers(app, appMeta)

	if (appMeta && !appMeta.registered) {
		appMeta.registered = true
	}

	return app
}

/**
 * @internal
 */
function registerRouter(
	registration: Registration,
	app: express.Router,
	globalMwares: express.RequestHandler[],
	parentSharedMwares: express.RequestHandler[] = [],
	appClass?: ClassType
) {
	const [constrainedPath, router] = isPathRouterTuple(registration) ? registration : [null, registration]

	// Attach plain express routers.
	if (constrainedPath && isExpressRouter(router)) {
		app.use(constrainedPath, router as express.Router)
		return
	}

	const routerInstance = isClass(router) ? new router() : router
	const routerClass = isClass(router) ? router : (routerInstance.constructor as ClassType)

	// Must be after instanciation to properly retrieve child routers from metadata.
	const routerMeta = extractRouterMeta(routerClass, appClass)

	if (!routerMeta || routerMeta.path == null) {
		throw new RefletExpressError(
			'ROUTER_DECORATOR_MISSING',
			`"${routerClass.name}" must be decorated with @Controller.`
		)
	}

	checkPathConstraint(constrainedPath, routerMeta, routerClass)

	// Attach middlewares/handlers to an intermediary router.
	const appInstance = express.Router(routerMeta.options)

	const routes = extractRoutes(routerClass)

	const sharedMwares = extractMiddlewares(routerClass)
	const sharedErrHandlers = extractErrorHandlers(routerClass)

	// Apply shared middlewares to the router instance
	// or to each of the routes if the class is attached on the base app.

	if (!routerMeta.scopedMiddlewares) {
		for (const mware of sharedMwares) {
			appInstance.use(wrapAsync(mware))
		}
	}

	for (const { path, method, key } of routes) {
		const routeMwares = extractMiddlewares(routerClass, key)
		const routeErrHandlers = extractErrorHandlers(routerClass, key)
		const paramsMwares = extractParamsMiddlewares(routerClass, key, [
			globalMwares,
			parentSharedMwares,
			sharedMwares,
			routeMwares,
		])

		const handler = createHandler(routerClass, routerInstance, key, appClass)

		appInstance[method](
			path,
			routerMeta.scopedMiddlewares ? sharedMwares.map(wrapAsync) : [],
			routeMwares.map(wrapAsync),
			paramsMwares.map(wrapAsync),
			handler,
			routeErrHandlers.map(wrapAsyncError),
			routerMeta.scopedMiddlewares ? sharedErrHandlers.map(wrapAsyncError) : []
		)
	}

	// Recursively attach children routers
	if (routerMeta.children) {
		// Keep track of all shared middlewares for dedupe.
		const parentSharedMwares_ = parentSharedMwares.concat(sharedMwares)

		const children =
			typeof routerMeta.children === 'function'
				? routerMeta.children(...extractChildrenDeps(routerInstance))
				: routerMeta.children

		for (const child of children) {
			registerRouter(child, appInstance, globalMwares, parentSharedMwares_, appClass)
		}
	}

	if (!routerMeta.scopedMiddlewares) {
		for (const errHandler of sharedErrHandlers) {
			appInstance.use(wrapAsyncError(errHandler))
		}
	}

	const routerPath = routerMeta.path === DYNAMIC_PATH ? constrainedPath! : routerMeta.path

	// Finally attach the router to the app
	app.use(routerPath, appInstance)
}

/**
 * Retrieves and attaches global middlewares and routes from an inherited `ExpressApplication` class.
 * Only executed once, if the user calls `register` multiple times on the same app.
 * @internal
 */
function registerRootHandlers(app: express.Application, appMeta?: ApplicationMeta) {
	if (!appMeta || appMeta.registered) {
		return
	}

	// Probability that the user has already attached middlewares before calling `register`.
	const preexistingGlobalMwares = getGlobalMiddlewares(app)

	const newGlobalMwares = extractMiddlewares(appMeta.class)

	for (const globalMware of newGlobalMwares) {
		app.use(wrapAsync(globalMware))
	}

	const routes = extractRoutes(appMeta.class)

	for (const { key, method, path } of routes) {
		const routeMwares = extractMiddlewares(appMeta.class, key)
		const routeErrHandlers = extractErrorHandlers(appMeta.class, key)
		const paramsMwares = extractParamsMiddlewares(appMeta.class, key, [
			preexistingGlobalMwares,
			newGlobalMwares,
			routeMwares,
		])

		const handler = createHandler(appMeta.class, app, key)

		app[method](
			path,
			routeMwares.map(wrapAsync),
			paramsMwares.map(wrapAsync),
			handler,
			routeErrHandlers.map(wrapAsyncError)
		)
	}
}

/**
 * Retrieves and attaches global error handlers from an inherited `ExpressApplication` class.
 * @internal
 */
function registerRootErrorHandlers(app: express.Application, appMeta?: ApplicationMeta) {
	if (!appMeta) {
		return
	}

	const globalErrorHandlers = extractErrorHandlers(appMeta.class)

	if (!globalErrorHandlers.length) {
		return
	}

	// Error handlers added at the end of the stack during the first `register` call,
	// are moved to the last position for subsequent calls, to keep their behavior global.
	if (appMeta.registered) {
		const stack = getRouterStack(app)

		for (const errHandler of globalErrorHandlers) {
			// Arrays of handlers (e.g. `finalHandler` with `notFoundHandler`) are flattened by express in multiple layers.
			const handlers: Function[] = Array.isArray(errHandler) ? flattenHandlers(errHandler) : [errHandler]

			const layerIndexes = handlers
				.map((handler) => stack.findIndex((layer) => unwrap(layer.handle) === handler))
				.filter((layerIndex) => layerIndex >= 0)

			/* istanbul ignore if - user has removed error handler before calling register again */
			if (!layerIndexes.length) {
				continue
			}

			// Remove from the end, to keep the remaining indexes valid.
			for (const layerIndex of layerIndexes.sort((a, b) => b - a)) {
				stack.splice(layerIndex, 1)
			}

			app.use(wrapAsyncError(errHandler))
		}
	} else {
		for (const errHandler of globalErrorHandlers) {
			app.use(wrapAsyncError(errHandler))
		}
	}
}

/**
 * @internal
 */
function flattenHandlers(handlers: any[]): Function[] {
	return handlers.reduce<Function[]>(
		(flat, handler) => flat.concat(Array.isArray(handler) ? flattenHandlers(handler) : handler),
		[]
	)
}

/**
 * @internal
 */
function isPathRouterTuple(registration: object): registration is [path: string | RegExp, router: object] {
	return Array.isArray(registration) && registration.length === 2
}

/**
 * @internal
 */
function checkPathConstraint(constrainedPath: string | RegExp | null, router: RouterMeta, routerClass: ClassType) {
	if (router.path === DYNAMIC_PATH) {
		if (constrainedPath === null) {
			throw new RefletExpressError(
				'DYNAMIC_ROUTER_PATH_UNDEFINED',
				`"${routerClass.name}" is dynamic and must be registered with a path.`
			)
		}

		// Stop there if dynamic path
		return
	}

	// Stop there if no constraint on path
	if (constrainedPath === null) {
		return
	}

	const notSameString =
		typeof router.path === 'string' && typeof constrainedPath === 'string' && router.path !== constrainedPath

	if (notSameString) {
		throw new RefletExpressError(
			'ROUTER_PATH_CONSTRAINED',
			`"${routerClass.name}" expects "${constrainedPath}" as root path. Actual: "${router.path}".`
		)
	}

	const notSameRegex =
		router.path instanceof RegExp &&
		constrainedPath instanceof RegExp &&
		router.path.source !== constrainedPath.source

	if (notSameRegex) {
		throw new RefletExpressError(
			'ROUTER_PATH_CONSTRAINED',
			`"${routerClass.name}" expects "${constrainedPath}" as root path. Actual: "${router.path}".`
		)
	}

	const shouldBeString = router.path instanceof RegExp && typeof constrainedPath === 'string'

	if (shouldBeString) {
		throw new RefletExpressError(
			'ROUTER_PATH_CONSTRAINED',
			`"${routerClass.name}" expects string "${constrainedPath}" as root path. Actual: "${router.path}" (regex).`
		)
	}

	const shouldBeRegex = typeof router.path === 'string' && constrainedPath instanceof RegExp

	if (shouldBeRegex) {
		throw new RefletExpressError(
			'ROUTER_PATH_CONSTRAINED',
			`"${routerClass.name}" expects regex "${constrainedPath}" as root path. Actual: "${router.path}" (string).`
		)
	}
}

/**
 * @internal
 */
function createHandler(
	routerClass: ClassType, // different from `routerInstance.constructor` in case of decorated ExpressApplication class.
	routerInstance: any,
	key: string | symbol,
	appClass?: ClassType
): express.Handler {
	const sendHandler = extractSendHandler(routerClass, key, appClass)

	// get from the instance instead of the prototype, so this can be a function property and not only a method.
	const fn = routerInstance[key] as Function

	const codePath = `${routerClass.name}.${String(key)}`

	if (typeof fn !== 'function') {
		throw new RefletExpressError('INVALID_ROUTE_TYPE', `"${codePath}" should be a function.`)
	}

	const paramsMappers = extractParamsMappers(routerClass, key)

	return (req, res, next) => {
		let args: any[]

		if (paramsMappers) {
			args = new Array(paramsMappers.length)

			for (let index = 0; index < paramsMappers.length; index++) {
				args[index] = paramsMappers[index](req, res, next)
			}
		} else {
			args = [req, res, next]
		}

		const result = fn.apply(routerInstance, args)

		// Handle or bypass sending the method's result according to @Send decorator,
		// if the response has already been sent to the client, we also bypass.
		if (!sendHandler || res.headersSent) {
			// Catch any returned promise, not only from `async` methods (plain functions returning a promise,
			// or async methods transpiled to an older target), to prevent unhandled rejections.
			return forwardRejection(result, next)
		}

		if (isPromise(result)) {
			// Convert to a native promise, as thenables might not implement `catch` or return themselves from `then`.
			return Promise.resolve(result)
				.then((value) => sendHandler(value, createSendContext(req, res, next)))
				.catch(nextOnRejection(next))
		}

		try {
			const sendResult = sendHandler(result, createSendContext(req, res, next))
			return isPromise(sendResult) ? Promise.resolve(sendResult).catch(nextOnRejection(next)) : undefined
		} catch (error) {
			next(error)
			return undefined
		}
	}
}

/**
 * Exported for tests only.
 * @internal
 */
export function getGlobalMiddlewares(app: express.Application): express.RequestHandler[] {
	const globalMwares: express.RequestHandler[] = []

	for (const layer of getRouterStack(app)) {
		// Exclude express 4 internal middlewares, routers, and routes (whose layer is named
		// 'bound dispatch' in express 4 and 'handle' in express 5, so we check the route property instead).
		if (layer.name !== 'query' && layer.name !== 'expressInit' && layer.name !== 'router' && !layer.route) {
			globalMwares.push(unwrap(layer.handle) as express.RequestHandler)
		}
	}

	return globalMwares
}

/**
 * Retrieves the stack of the application main router:
 * `app._router` with express 4 (might be undefined before the app is properly initialized),
 * `app.router` with express 5.
 *
 * Exported for tests only.
 * @internal
 */
export function getRouterStack(app: express.Application): express._Router['stack'] {
	// Express 4 throws when accessing `app.router`.
	const router: express._Router | undefined = isExpress4(app) ? app._router : (app as any).router

	return router ? router.stack : []
}
