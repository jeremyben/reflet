import * as express from 'express'
import { Readable } from 'stream'
import { ClassType, ClassOrMethodDecorator, ClassOrTypedMethodDecorator } from './interfaces'
import { isReadableStream } from './type-guards'
import { RefletExpressError } from './reflet-error'
import { defineMetadata, getOwnMetadata } from './metadata-map'

const METAKEY_SEND = Symbol('send')

/**
 * Tells express to handle the method's return value and send it.
 *
 * @param options - Force json response type.
 * Return value will be sent with [`res.send`](https://expressjs.com/en/4x/api.html#res.send) by default.
 * Switch `json` option to `true` to send it with [`res.json`](https://expressjs.com/en/4x/api.html#res.json)
 *
 * ------
 * @example
 * ```ts
 * class Foo {
 *   ＠Send({ json: true })
 *   ＠Get('/some')
 *   get() {
 *     return 'bar' // content-type: application-json
 *   }
 * }
 * ```
 * ------
 * @public
 */
export function Send(options?: Send.Options): Send.Decorator

/**
 * Handle the method's return value with a custom handler.
 *
 * The handler can delegate sending to the default `send` and `json` functions of its context,
 * which handle streams and other edge cases like `@Send()` and `@Send({ json: true })` do.
 *
 * ------
 * @example
 * ```ts
 * class Foo {
 *   ＠Send<string>((data, { json }) => {
 *     json({ hello: data })
 *   })
 *   ＠Get('/some')
 *   get() {
 *     return 'world'
 *   }
 * }
 * ```
 * ------
 * @public
 */
export function Send<T>(handler?: Send.Handler<T>): Send.Decorator<T>
export function Send(optionsOrHandler: Send.Options | Send.Handler<any> = {}): Send.Decorator {
	return (target, key, descriptor) => {
		const sendHandler: Send.Handler<any> =
			typeof optionsOrHandler === 'function'
				? optionsOrHandler
				: optionsOrHandler.json
				? handleWithJsonMethod
				: handleWithSendMethod

		if (key) {
			defineMetadata(METAKEY_SEND, sendHandler, target, key)
		} else {
			defineMetadata(METAKEY_SEND, sendHandler, (target as Function).prototype)
		}
	}
}

export namespace Send {
	/**
	 * Options for `@Send` decorator.
	 * @public
	 */
	export type Options = {
		/** Forces using express `res.json` method to send response */
		json?: boolean
	}

	/**
	 * @public
	 */
	export type Handler<T> = (data: Awaited<T>, context: Send.Context) => void | Promise<void>

	/**
	 * Context of a custom `@Send` handler.
	 * @public
	 */
	export type Context = {
		req: express.Request
		res: express.Response
		next: express.NextFunction

		/**
		 * Sends a value like `@Send()` does, with express `res.send` method.
		 * Readable streams are piped to the response, with their errors forwarded to `next`.
		 */
		send: (value: unknown) => void

		/**
		 * Sends a value like `@Send({ json: true })` does, with express `res.json` method.
		 * Readable streams are piped to the response, with their errors forwarded to `next`.
		 */
		json: (value: unknown) => void
	}

	/**
	 * Equivalent to a union of `ClassDecorator` and `MethodDecorator`.
	 * @public
	 */
	export type Decorator<T = any> = ClassOrTypedMethodDecorator<T> & { __expressSend?: never }

	/**
	 * Prevents a method from having its return value being sent,
	 * if a `@Send` decorator is applied to its class.
	 *
	 * @example
	 * ```ts
	 * ＠Send()
	 * class Foo {
	 *   ＠Get('/some')
	 *   get() {
	 *     return 'hi'
	 *   }
	 *
	 *   ＠Send.Dont()
	 *   ＠Put('/some')
	 *   replace(req: Request, res: Response, next: NextFunction) {
	 *     res.send('hi')
	 *   }
	 * }
	 * ```
	 * ------
	 * @public
	 */
	export function Dont(): Send.Dont.Decorator
	export function Dont(...args: Parameters<Send.Dont.Decorator>): void
	export function Dont(targetMaybe?: any, keyMaybe?: any): Send.Dont.Decorator | void {
		if (targetMaybe) {
			if (keyMaybe) defineMetadata(METAKEY_SEND, null, targetMaybe, keyMaybe)
			else defineMetadata(METAKEY_SEND, null, (targetMaybe as Function).prototype)
		} else {
			return (target, key, descriptor) => {
				if (key) defineMetadata(METAKEY_SEND, null, target, key)
				else defineMetadata(METAKEY_SEND, null, (target as Function).prototype)
			}
		}
	}

	export namespace Dont {
		/**
		 * Equivalent to a union of `ClassDecorator` and `MethodDecorator`.
		 * @public
		 */
		export type Decorator = ClassOrMethodDecorator & { __expressSendDont?: never }
	}
}

/**
 * @internal
 */
export function extractSendHandler(
	target: ClassType,
	key: string | symbol,
	appClass?: ClassType
): Send.Handler<any> | null | undefined {
	// Send decorator on method
	const methodSendHandler: Send.Handler<any> | null | undefined = getOwnMetadata(METAKEY_SEND, target.prototype, key)

	if (methodSendHandler !== undefined) {
		return methodSendHandler
	}

	// Send decorator on router
	const routerSendHandler: Send.Handler<any> | null | undefined = getOwnMetadata(METAKEY_SEND, target.prototype)

	if (routerSendHandler !== undefined) {
		return routerSendHandler
	}

	// No Send decorator on method or router
	const appSendHandler: Send.Handler<any> | undefined = appClass
		? getOwnMetadata(METAKEY_SEND, appClass.prototype)
		: undefined

	return appSendHandler
}

/**
 * Context passed to `@Send` handlers, with the default send functions.
 * @internal
 */
export function createSendContext(
	req: express.Request,
	res: express.Response,
	next: express.NextFunction
): Send.Context {
	const base = { req, res, next }

	return {
		req,
		res,
		next,
		send: (value) => handleWithSendMethod(value, base),
		json: (value) => handleWithJsonMethod(value, base),
	}
}

/**
 * @internal
 */
function handleWithSendMethod(
	value: any,
	{ req, res, next }: { req: express.Request; res: express.Response; next: express.NextFunction }
) {
	// Readable stream
	if (isReadableStream(value)) {
		sendStream(value, res, next)
		return
	}

	// Response object itself
	if (value === res) {
		// A stream is piping to the response so we let it go
		if (res.listenerCount('unpipe') > 0) {
			return
		}

		// The response will try to send itself, which will cause a cryptic error
		// ('TypeError: Converting circular structure to JSON')
		next(new RefletExpressError('RESPONSE_OBJECT_SENT', `Cannot send the response object.`))
		return
	}

	// Express 4 treats a number as a status code (deprecated), express 5 sends it as json.
	if (typeof value === 'number') {
		res.json(value)
		return
	}

	res.send(value)
}

/**
 * @internal
 */
function handleWithJsonMethod(
	value: any,
	{ req, res, next }: { req: express.Request; res: express.Response; next: express.NextFunction }
) {
	// Readable stream
	if (isReadableStream(value)) {
		sendStream(value, res, next)
		return
	}

	// Response object itself
	if (value === res) {
		// A stream is piping to the response so we let it go
		if (res.listenerCount('unpipe') > 0) {
			return
		}

		// The response will try to send itself, which will cause a cryptic error
		// ('TypeError: Converting circular structure to JSON')
		next(new RefletExpressError('RESPONSE_OBJECT_SENT', `Cannot send the response object.`))
		return
	}

	res.json(value)
}

/**
 * Pipes a readable stream to the response, and forwards stream errors to `next` instead of crashing the process.
 * Also destroys the source stream if the client closes the connection prematurely.
 *
 * Doesn't use `stream.pipeline` which would destroy the response on error,
 * and prevent error handlers from sending a proper error response if headers are not sent yet.
 * @internal
 */
function sendStream(stream: Readable, res: express.Response, next: express.NextFunction) {
	let errored = false

	// Keep listening after the first error, so that subsequent errors don't crash the process.
	stream.on('error', (error) => {
		if (errored) return
		errored = true
		stream.unpipe(res)

		// The response is partially sent and can't be completed: close it so that the client doesn't hang.
		if (res.headersSent) {
			res.destroy()
		}

		next(error)
	})

	res.once('close', () => {
		// Stream-like objects might not implement `destroy`.
		if (!stream.readableEnded && !stream.destroyed && typeof stream.destroy === 'function') {
			stream.destroy()
		}
	})

	stream.pipe(res)
}
